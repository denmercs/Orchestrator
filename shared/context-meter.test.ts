import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MANAGER_ACT_TOKENS,
  STEP_ACT_TOKENS,
  actStrategy,
  detectCompaction,
  nextWarning,
  readContext,
  shouldAutoCompact,
  type ContextReading,
  type CompactionItem,
  type ContextSnapshot,
  type Level,
  thresholdsFor,
  type MeterPolicy,
  type WarningMemory,
} from "./context-meter";

const THRESHOLDS: MeterPolicy = {
  step: { warn: 50, act: 75, mode: "compact" },
  fallback: { warn: 50, act: 75, mode: "fresh" },
};
const MAX = 200_000;

function snapshot(used: number | null, commands: string[] = ["compact"]): ContextSnapshot {
  return {
    usage: used === null ? null : { contextWindowUsedTokens: used, contextWindowMaxTokens: MAX },
    commands: commands.map((name) => ({ name })),
  };
}

test("readContext: unknown usage reads unknown and basic", () => {
  assert.deepEqual(readContext(snapshot(null, []), THRESHOLDS), {
    used: null,
    max: null,
    level: "unknown",
    capability: "basic",
    strategy: "fresh",
  });
});

test("readContext: usage without a used count reads unknown", () => {
  const reading = readContext({ usage: { contextWindowMaxTokens: MAX }, commands: [] }, THRESHOLDS);
  assert.equal(reading.level, "unknown");
  assert.equal(reading.capability, "basic");
});

test("readContext: 99k is ok, 100k is amber, 150k is red", () => {
  assert.equal(readContext(snapshot(99_999), THRESHOLDS).level, "ok");
  assert.equal(readContext(snapshot(100_000), THRESHOLDS).level, "amber");
  assert.equal(readContext(snapshot(150_000), THRESHOLDS).level, "red");
});

test("readContext: the level crosses at the step's percent of max", () => {
  const policy: MeterPolicy = { step: { warn: 20, act: 40, mode: "fresh" }, fallback: THRESHOLDS.fallback };
  const level = (used: number, max: number) =>
    readContext({ usage: { contextWindowUsedTokens: used, contextWindowMaxTokens: max }, commands: [] }, policy).level;
  assert.equal(level(39_999, 100_000), "amber");
  assert.equal(level(40_000, 100_000), "red");
  assert.equal(level(19_999, 100_000), "ok");
  assert.equal(level(20_000, 100_000), "amber");
  assert.equal(level(20_000, 1_000_000), "ok");
});

test("readContext: a missing max uses the fallback percent of 200k, not the step's", () => {
  const policy: MeterPolicy = {
    step: { warn: 10, act: 20, mode: "fresh" },
    fallback: { warn: 50, act: 75, mode: "fresh" },
  };
  const level = (used: number) => readContext({ usage: { contextWindowUsedTokens: used }, commands: [] }, policy).level;
  assert.equal(level(99_999), "ok");
  assert.equal(level(100_000), "amber");
  assert.equal(level(150_000), "red");
});

test("thresholdsFor: tokens from the step's percent of max, or the fallback's of 200k", () => {
  const policy: MeterPolicy = {
    step: { warn: 70, act: 85, mode: "compact" },
    fallback: { warn: 50, act: 75, mode: "fresh" },
  };
  assert.deepEqual(thresholdsFor(policy, 1_000_000), { amber: 700_000, red: 850_000 });
  assert.deepEqual(thresholdsFor(policy, null), { amber: 100_000, red: 150_000 });
});

test("readContext: a max of 0 counts as missing, so it uses the fallback and is not red", () => {
  const reading = readContext({ usage: { contextWindowUsedTokens: 120_000, contextWindowMaxTokens: 0 }, commands: [] }, THRESHOLDS);
  assert.equal(reading.max, null);
  assert.equal(reading.level, "amber");
});

test("readContext: /compact listed with usage is full and native", () => {
  assert.deepEqual(readContext(snapshot(120_000, ["compact"]), THRESHOLDS), {
    used: 120_000,
    max: MAX,
    level: "amber",
    capability: "full",
    strategy: "native",
  });
});

test("readContext: no /compact with usage is partial and fresh", () => {
  const reading = readContext(snapshot(120_000, ["review"]), THRESHOLDS);
  assert.equal(reading.capability, "partial");
  assert.equal(reading.strategy, "fresh");
});

test("readContext: only autocompact listed is fresh", () => {
  assert.equal(readContext(snapshot(120_000, ["autocompact"]), THRESHOLDS).strategy, "fresh");
});

test("readContext: basic with /compact listed is still native", () => {
  const reading = readContext(snapshot(null, ["compact"]), THRESHOLDS);
  assert.equal(reading.capability, "basic");
  assert.equal(reading.strategy, "native");
});

function reading(level: Level): ContextReading {
  const used = { ok: 50_000, amber: 120_000, red: 160_000, unknown: null }[level];
  return {
    used,
    max: used === null ? null : MAX,
    level,
    capability: used === null ? "basic" : "full",
    strategy: "native",
  };
}

const fresh: WarningMemory = { warned: [], mode: "normal", auto: "armed" };

test("nextWarning: first amber warns amber", () => {
  assert.deepEqual(nextWarning(fresh, reading("amber")), { level: "amber" });
});

test("nextWarning: amber again after an amber warning is silent", () => {
  assert.equal(nextWarning({ warned: ["amber"], mode: "normal", auto: "armed" }, reading("amber")), null);
});

test("nextWarning: red after amber warns red", () => {
  assert.deepEqual(nextWarning({ warned: ["amber"], mode: "normal", auto: "armed" }, reading("red")), { level: "red" });
});

test("nextWarning: a jump from ok straight to red warns red only", () => {
  assert.equal(nextWarning(fresh, reading("ok")), null);
  assert.deepEqual(nextWarning(fresh, reading("red")), { level: "red" });
});

test("nextWarning: red again after a red warning is silent", () => {
  assert.equal(nextWarning({ warned: ["amber", "red"], mode: "normal", auto: "armed" }, reading("red")), null);
});

test("nextWarning: Remind skips amber and warns at red", () => {
  const remind: WarningMemory = { warned: [], mode: "remind", auto: "armed" };
  assert.equal(nextWarning(remind, reading("amber")), null);
  assert.deepEqual(nextWarning(remind, reading("red")), { level: "red" });
});

test("nextWarning: Ignore silences amber and red", () => {
  const ignore: WarningMemory = { warned: [], mode: "ignore", auto: "armed" };
  assert.equal(nextWarning(ignore, reading("amber")), null);
  assert.equal(nextWarning(ignore, reading("red")), null);
});

test("nextWarning: unknown level never warns", () => {
  assert.equal(nextWarning(fresh, reading("unknown")), null);
});

function at(used: number): ContextReading {
  return { used, max: MAX, level: "ok", capability: "full", strategy: "native" };
}

const completed: CompactionItem = { type: "compaction", status: "completed", preTokens: 140_000 };

test("detectCompaction: a completed compaction item beats an inferred drop", () => {
  assert.deepEqual(detectCompaction(at(130_000), at(20_000), [completed]), {
    kind: "native",
    preTokens: 140_000,
  });
});

test("detectCompaction: a loading compaction item alone is not native", () => {
  const loading: CompactionItem = { type: "compaction", status: "loading" };
  assert.notEqual(detectCompaction(at(130_000), at(125_000), [loading])?.kind, "native");
});

test("detectCompaction: a drop under half with no item is inferred", () => {
  assert.deepEqual(detectCompaction(at(130_000), at(40_000), [{ type: "assistant_message" }]), {
    kind: "inferred",
    preTokens: 130_000,
  });
});

test("detectCompaction: a small drop or a rise is no compaction", () => {
  assert.equal(detectCompaction(at(130_000), at(100_000), []), null);
  assert.equal(detectCompaction(at(130_000), at(140_000), []), null);
});

test("detectCompaction: no previous reading and no item is no compaction", () => {
  assert.equal(detectCompaction(null, at(40_000), []), null);
});

const GO = { enabled: true, running: false, pendingPermissions: false, completed: true, replay: false };

test("shouldAutoCompact: red, armed and every guard clear compacts", () => {
  assert.equal(shouldAutoCompact(fresh, reading("red"), GO), true);
});

test("shouldAutoCompact: amber and ok do not compact", () => {
  assert.equal(shouldAutoCompact(fresh, reading("amber"), GO), false);
  assert.equal(shouldAutoCompact(fresh, reading("ok"), GO), false);
});

test("shouldAutoCompact: Ignore does not compact", () => {
  assert.equal(shouldAutoCompact({ ...fresh, mode: "ignore" }, reading("red"), GO), false);
});

test("shouldAutoCompact: already sent or skipped does not compact", () => {
  assert.equal(shouldAutoCompact({ ...fresh, auto: "sent" }, reading("red"), GO), false);
  assert.equal(shouldAutoCompact({ ...fresh, auto: "skipped" }, reading("red"), GO), false);
});

test("shouldAutoCompact: running, pending permission, unfinished turn, replay agent or setting off do not compact", () => {
  assert.equal(shouldAutoCompact(fresh, reading("red"), { ...GO, running: true }), false);
  assert.equal(shouldAutoCompact(fresh, reading("red"), { ...GO, pendingPermissions: true }), false);
  assert.equal(shouldAutoCompact(fresh, reading("red"), { ...GO, completed: false }), false);
  assert.equal(shouldAutoCompact(fresh, reading("red"), { ...GO, replay: true }), false);
  assert.equal(shouldAutoCompact(fresh, reading("red"), { ...GO, enabled: false }), false);
});

test("actStrategy: fresh mode starts fresh even with /compact", () => {
  const reading = readContext(snapshot(150_000), THRESHOLDS);
  assert.deepEqual(actStrategy("fresh", reading), { strategy: "fresh", fallback: false });
});

test("actStrategy: compact mode with /compact is native", () => {
  const reading = readContext(snapshot(150_000), THRESHOLDS);
  assert.deepEqual(actStrategy("compact", reading), { strategy: "native", fallback: false });
});

test("actStrategy: compact mode without /compact falls back to fresh", () => {
  const reading = readContext(snapshot(150_000, []), THRESHOLDS);
  assert.deepEqual(actStrategy("compact", reading), { strategy: "fresh", fallback: true });
});

test("MANAGER_ACT_TOKENS caps manager compaction at 100k with amber ordered below red", () => {
  assert.equal(MANAGER_ACT_TOKENS, 100_000);
  const step = { warn: 70, act: 85, mode: "compact" as const };
  const policy = { step, fallback: step, actTokens: MANAGER_ACT_TOKENS };
  const thresholds = thresholdsFor(policy, 1_000_000);
  assert.equal(thresholds.red, 100_000);
  assert.ok(thresholds.amber < thresholds.red);
});

test("STEP_ACT_TOKENS caps 1M-window loop steps at 180k without changing 200k thresholds", () => {
  assert.equal(STEP_ACT_TOKENS, 180_000);
  const step = { warn: 70, act: 85, mode: "compact" as const };
  const policy = { step, fallback: step, actTokens: STEP_ACT_TOKENS };
  assert.equal(thresholdsFor(policy, 1_000_000).red, 180_000);
  assert.deepEqual(thresholdsFor(policy, 200_000), { amber: 140_000, red: 170_000 });
});

test("thresholdsFor: actTokens caps red, and warn at the same share of the cap, only when under the window's act", () => {
  const step = { warn: 70, act: 85, mode: "compact" as const };
  const policy = { step, fallback: step, actTokens: 300_000 };
  assert.deepEqual(thresholdsFor(policy, 1_000_000), { amber: (300_000 * 70) / 85, red: 300_000 });
  assert.deepEqual(thresholdsFor(policy, 200_000), { amber: 140_000, red: 170_000 });
  assert.deepEqual(thresholdsFor(policy, null), { amber: 140_000, red: 170_000 });
});
