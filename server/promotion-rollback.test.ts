import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentProfile } from "../shared/agent-profiles";
import type { TelemetryRow } from "./context-telemetry";
import { promotionBlocked, rollbacksFor } from "./promotion-rollback";
import type { StoryInput } from "./repo-targets";
import type { TuningHistoryEntry } from "./tuning";

const KEY = "profile.implement";
const hour = (i: number) => new Date(Date.UTC(2026, 10, 1) + i * 3_600_000).toISOString();

// A merged story at hour `i`; `fail` means a failed review, `holdout` puts it in the memory holdout arm.
function story(id: string, i: number, { fail = false, holdout = false } = {}): StoryInput {
  const meta = `${fail ? "review_rounds: 1\n" : ""}${holdout ? "memory_arm: holdout\n" : ""}`;
  return { initiative: "init", id, mergedAt: hour(i), text: `---\ntitle: ${id}\n${meta}---\n\n## Outcome\n` };
}

const costRow = (id: string, cost: number): TelemetryRow => ({ initiative: "init", story: id, at: hour(0), turnCostUsd: cost }) as TelemetryRow;

const profiles: AgentProfile[] = [
  { id: "p_old", name: "old", provider: "cursor", model: "grok-4.7" },
  { id: "p_cheap", name: "cheap", provider: "cursor", model: "composer-2.5" },
  { id: "p_claude", name: "claude", provider: "claude", model: "claude-haiku-5-5" },
];

const promotion = (from: unknown = "p_old", extra: Partial<TuningHistoryEntry> = {}): TuningHistoryEntry => ({ at: hour(20), key: KEY, from, to: "p_cheap", why: "trials won", ...extra });

// 12 stories before the promotion (all clean, cost 10) and `after` stories after it with the given failures and cost.
function world(after: { count?: number; failing?: number; cost?: number; holdout?: number } = {}) {
  const { count = 12, failing = 0, cost = 10, holdout = 0 } = after;
  const stories: StoryInput[] = [];
  const rows: TelemetryRow[] = [];
  for (let i = 0; i < 12; i++) {
    stories.push(story(`b${i}`, i));
    rows.push(costRow(`b${i}`, 10));
  }
  for (let i = 0; i < count; i++) {
    stories.push(story(`a${i}`, 21 + i, { fail: i < failing }));
    rows.push(costRow(`a${i}`, cost));
  }
  // Holdout stories are terrible, but they must not count.
  for (let i = 0; i < holdout; i++) {
    stories.push(story(`h${i}`, 21 + i, { fail: true, holdout: true }));
    rows.push(costRow(`h${i}`, 99));
  }
  return { stories, rows };
}

const run = (w: ReturnType<typeof world>, history = [promotion()], overrides: Record<string, string | number> = { [KEY]: "p_cheap" }) =>
  rollbacksFor({ history, stories: w.stories, rows: w.rows, overrides, profiles });

test("11 worse stories after a promotion do nothing, 12 roll it back to the recorded profile and name both numbers", () => {
  // Arrange and act: every story after the promotion fails its first review.
  const eleven = run(world({ count: 11, failing: 11 }));
  const twelve = run(world({ failing: 12 }));

  // Assert: the window minimum applies, and the reason shows the success share before and after.
  assert.deepEqual(eleven, []);
  assert.equal(twelve.length, 1);
  assert.equal(twelve[0].key, KEY);
  assert.equal(twelve[0].to, "p_old");
  assert.match(twelve[0].why, /success 0% against 100%/);
});

test("a promotion with fewer than 12 stories before it is still judged against what merged before", () => {
  // Arrange: 3 clean stories before the promotion and 12 failing ones after
  const w = world({ failing: 12 });
  const stories = w.stories.filter((s) => !/^b([3-9]|1[01])$/.test(s.id));
  // Act
  const result = run({ ...w, stories });
  // Assert: the short before-window is enough, and an empty one is not
  assert.equal(result.length, 1);
  assert.deepEqual(run({ ...w, stories: stories.filter((s) => !s.id.startsWith("b")) }), []);
});

test("holdout stories count toward neither the 12 nor the numbers", () => {
  // Arrange: 11 clean stories after, plus 5 awful holdout stories that would make 16 and drag the numbers down.
  const w = world({ count: 11, holdout: 5 });
  // Act and assert: no rollback at 11 window stories.
  assert.deepEqual(run(w), []);
  // And with 12 clean window stories the holdout ones still do not make it worse.
  assert.deepEqual(run(world({ count: 12, holdout: 5 })), []);
});

test("equal or better numbers do nothing; a lower success share or cost of at least 1.1 times rolls back", () => {
  // Arrange and act: the same 12 stories after, with no change, one failure, and costs at 1.1 and 1.05 times.
  // Assert: only the worse ones roll back.
  assert.deepEqual(run(world()), []);
  assert.equal(run(world({ failing: 1 })).length, 1);
  assert.equal(run(world({ cost: 11 })).length, 1);
  // 1.05 times is inside the gap.
  assert.deepEqual(run(world({ cost: 10.5 })), []);
  assert.match(run(world({ cost: 11 }))[0].why, /median cost 11\.00 against 10\.00/);
});

test("a promotion whose key was changed by hand since is left alone", () => {
  // Arrange: 12 worse stories, but the override no longer reads as the promoted profile
  const w = world({ failing: 12 });
  // Act and assert: a different value, or none, is not judged
  assert.deepEqual(run(w, [promotion()], { [KEY]: "p_manual" }), []);
  assert.deepEqual(run(w, [promotion()], {}), []);
});

test("a recorded profile on another provider, or one the host no longer has, is not rolled back to", () => {
  // Arrange: 12 worse stories, so only the `from` profile decides
  const w = world({ failing: 12 });
  // Act and assert: never mix providers, and never put back an id the host lacks
  assert.deepEqual(run(w, [promotion("p_claude")]), []);
  assert.deepEqual(run(w, [promotion("p_gone")]), []);
  assert.deepEqual(run(w, [promotion(42)]), []);
});

test("a promotion from the default (from null) rolls back to null, which clears the override", () => {
  // Arrange and act: 12 worse stories after a promotion that replaced the default
  const result = run(world({ failing: 12 }), [promotion(null)]);
  // Assert: the rollback target is null
  assert.equal(result.length, 1);
  assert.equal(result[0].to, null);
});

test("a rollback entry is never judged itself, and a promotion that was rolled back is not judged again", () => {
  // Arrange: 12 worse stories, and a rollback entry newer than the promotion
  const w = world({ failing: 12 });
  const rolled = { at: hour(40), key: KEY, from: "p_cheap", to: "p_old", why: "worse", rollback: true as const };
  assert.deepEqual(run(w, [promotion(), rolled], { [KEY]: "p_old" }), []);
  // Even when the override still reads as the rollback's target value, the entry is not a promotion.
  assert.deepEqual(run(w, [{ ...promotion(), rollback: true }], { [KEY]: "p_cheap" }), []);
});

test("only profile keys are judged", () => {
  // Arrange: 12 worse stories after a tuner (non-profile) change
  const w = world({ failing: 12 });
  // Act and assert: L3 rolls those back, not this rule
  assert.deepEqual(rollbacksFor({ history: [{ at: hour(20), key: "reviewRounds", from: 3, to: 2, why: "tuner" }], stories: w.stories, rows: w.rows, overrides: { reviewRounds: 2 }, profiles }), []);
});

test("a profile is blocked until 24 window stories have merged since a rollback away from it", () => {
  // Arrange: a rollback at hour 30 away from p_cheap; stories after it, some of them holdout.
  const rolled = { at: hour(30), key: KEY, from: "p_cheap", to: "p_old", why: "worse", rollback: true as const };
  const after = (count: number, holdout = 0) => [
    ...Array.from({ length: count }, (_, i) => story(`n${i}`, 31 + i)),
    ...Array.from({ length: holdout }, (_, i) => story(`h${i}`, 31 + i, { holdout: true })),
  ];

  // Act and assert: 23 window stories still block (holdout ones do not count), 24 free it.
  assert.equal(promotionBlocked([promotion(), rolled], after(23, 10), KEY, "p_cheap"), true);
  assert.equal(promotionBlocked([promotion(), rolled], after(24, 10), KEY, "p_cheap"), false);
  // Another profile on the same key, another key, and a key without a rollback are not blocked.
  assert.equal(promotionBlocked([promotion(), rolled], after(1), KEY, "p_other"), false);
  assert.equal(promotionBlocked([promotion(), rolled], after(1), "profile.review", "p_cheap"), false);
  assert.equal(promotionBlocked([promotion()], after(1), KEY, "p_cheap"), false);
});
