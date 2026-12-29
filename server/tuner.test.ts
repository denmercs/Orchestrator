import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { StoryInput } from "./repo-targets";
import type { TelemetryRow } from "./context-telemetry";
import { MIN_STORIES, NUDGES, TUNER_FILE, applyTune, planTune, readTuner, windowStories, writeTuner, type TunerState } from "./tuner";
import { TUNING_FILE, isProtected, setTuning, tunableFor } from "./tuning";

const NONE: TunerState = { trial: null, blocked: [], lastAt: null };

function story(id: string, mergedAt: string, arm?: string): StoryInput {
  const arms = arm ? `memory_arm: ${arm}\n` : "";
  return { initiative: "init", id, mergedAt, text: `---\nstatus: merged\n${arms}---\n\n## Outcome\n` };
}

// `count` stories, one per day, all merged after 2026-01-01.
function stories(count: number): StoryInput[] {
  return Array.from({ length: count }, (_, i) => story(`s${i}`, `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00Z`));
}

function repoWith(content?: string): string {
  const root = mkdtempSync(join(tmpdir(), "tuner-"));
  if (content !== undefined) {
    mkdirSync(dirname(join(root, TUNER_FILE)), { recursive: true });
    writeFileSync(join(root, TUNER_FILE), content);
  }
  return root;
}

test("the window drops holdout stories and sorts by merge time", () => {
  // Arrange: out of order, one holdout, one auto, one with no arm (from before holdout existed)
  const input = [story("c", "2026-03-03T00:00:00Z"), story("h", "2026-03-02T00:00:00Z", "holdout"), story("a", "2026-03-01T00:00:00Z", "auto")];

  // Act + Assert: the holdout story is gone, the rest are oldest first
  assert.deepEqual(windowStories(input).map((s) => s.id), ["a", "c"]);
});

test("the window drops merged stories with no usable merge time", () => {
  // Arrange: `fileSource` gives "" for a merged story without merged_at; it must neither sort in nor count toward the sample
  const input = [story("a", "2026-03-01T00:00:00Z"), story("none", ""), story("bad", "not a date"), story("b", "2026-03-02T00:00:00Z")];

  // Act + Assert
  assert.deepEqual(windowStories(input).map((s) => s.id), ["a", "b"]);
});

test("under the minimum of stories there is nothing to do", () => {
  assert.equal(MIN_STORIES, 12);
  assert.deepEqual(planTune(stories(MIN_STORIES - 1), NONE), { kind: "none" });
});

test("holdout stories do not count toward the minimum", () => {
  // Arrange: 11 window stories plus 3 holdout ones
  const input = [...stories(11), story("h1", "2026-03-01T00:00:00Z", "holdout"), story("h2", "2026-03-02T00:00:00Z", "holdout"), story("h3", "2026-03-03T00:00:00Z", "holdout")];

  // Act + Assert: 14 merged stories, still under the minimum
  assert.deepEqual(planTune(input, NONE), { kind: "none" });
});

test("only stories merged since the last change count toward the minimum", () => {
  // Arrange: 14 stories, the last change after the 5th, so 9 are since
  const state: TunerState = { ...NONE, lastAt: "2026-02-05T12:00:00Z" };

  // Act + Assert
  assert.deepEqual(planTune(stories(14), state), { kind: "none" });
});

test("a tuner file round-trips", () => {
  const root = repoWith();
  const state: TunerState = { trial: null, blocked: [{ key: "implementCycles", direction: -1, at: "2026-02-01T00:00:00Z" }], lastAt: "2026-02-01T00:00:00Z" };

  writeTuner(root, state);

  assert.deepEqual(readTuner(root), state);
});

test("a missing or invalid tuner file reads as empty state", () => {
  assert.deepEqual(readTuner(repoWith()), NONE);
  assert.deepEqual(readTuner(repoWith("{not json")), NONE);
  assert.deepEqual(readTuner(repoWith(JSON.stringify({ trial: 5, blocked: "x", lastAt: 7 }))), NONE);
});

// One merged story per day with a `variance` line; `index` 0 has one failed review (so two rounds) and the rest passed first time.
function scored(index: number, costVariance: number | null): StoryInput {
  const rounds = index === 0 ? "review_rounds: 1\n" : "";
  const variance = JSON.stringify({ costUsd: costVariance, reviewRounds: 1, fixAttempts: 1, minutes: 1 });
  const day = String(index + 1).padStart(2, "0");
  return { initiative: "init", id: `s${index}`, mergedAt: `2026-02-${day}T00:00:00Z`, text: `---\nstatus: merged\n${rounds}variance: ${variance}\n---\n\n## Outcome\n` };
}

// Twelve stories whose cost ran `variances` times its expected.
function costRun(variances: Array<number | null>): StoryInput[] {
  return variances.map((v, i) => scored(i, v));
}

// Every story cost $2 (a $3 story would be i = 11), as telemetry turn rows.
function costRows(count: number): TelemetryRow[] {
  return Array.from({ length: count }, (_, i) => ({ at: "2026-02-01T00:00:00Z", initiative: "init", story: `s${i}`, turnCostUsd: i === 11 ? 3 : 2 }) as TelemetryRow);
}

const OVER = Array<number>(12).fill(1.3);

test("a consistent cost gap starts a trial on the first nudge with the baseline of those stories", () => {
  // Act
  const action = planTune(costRun(OVER), NONE, costRows(12));

  // Assert: 85 is the default, one step down is 80; 11 of 12 passed first time, median cost $2, mean 13/12 rounds
  assert.deepEqual(action, {
    kind: "start",
    key: "contextAct.implement",
    from: 85,
    to: 80,
    why: "costUsd median 1.3 over 12 stories",
    baseline: { successShare: 11 / 12, medianCost: 2, meanRounds: 13 / 12 },
  });
});

test("a gap that is not consistent starts nothing", () => {
  // Arrange: 7 of 12 over with a high median, and 8 of 12 over with a median under 1.10
  const fewOver = [...Array<number>(7).fill(1.5), ...Array<number>(5).fill(0.8)];
  const lowMedian = [...Array<number>(8).fill(1.05), ...Array<number>(4).fill(0.5)];

  // Act + Assert
  assert.deepEqual(planTune(costRun(fewOver), NONE, costRows(12)), { kind: "none" });
  assert.deepEqual(planTune(costRun(lowMedian), NONE, costRows(12)), { kind: "none" });
});

test("exactly 12 stories since the last change act and 11 do not", () => {
  assert.equal(planTune(costRun(OVER), NONE, costRows(12)).kind, "start");
  assert.deepEqual(planTune(costRun(OVER.slice(1)), NONE, costRows(12)), { kind: "none" });
});

test("a setting at its bound hands over to the next nudge", () => {
  // Act: the host act % is already at its floor of 75
  const action = planTune(costRun(OVER), NONE, costRows(12), { "contextAct.implement": 75 });

  // Assert
  assert.deepEqual({ kind: action.kind, ...(action.kind === "start" && { key: action.key, from: action.from, to: action.to }) }, { kind: "start", key: "implementCycles", from: 6, to: 5 });
});

test("a blocked direction is skipped for the next nudge", () => {
  const state: TunerState = { ...NONE, blocked: [{ key: "contextAct.implement", direction: -1, at: "2026-01-01T00:00:00Z" }] };

  const action = planTune(costRun(OVER), state, costRows(12));

  assert.equal(action.kind === "start" && action.key, "implementCycles");
});

test("nothing starts when every nudge is blocked or at a bound", () => {
  // Arrange: the first is blocked, the second is at 1, the third is at 1
  const state: TunerState = { ...NONE, blocked: [{ key: "contextAct.implement", direction: -1, at: "2026-01-01T00:00:00Z" }] };

  // Act + Assert
  assert.deepEqual(planTune(costRun(OVER), state, costRows(12), { implementCycles: 1, reviewRounds: 1 }), { kind: "none" });
});

test("applying a start moves one step, says why in the history and records the trial", () => {
  // Arrange
  const root = repoWith();
  const action = planTune(costRun(OVER), NONE, costRows(12));

  // Act
  applyTune(root, action, NONE, "2026-03-01T00:00:00Z");

  // Assert: the tuning file holds the new value and the history entry; the tuner file holds the trial and the change time
  const entry = JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")).settings["contextAct.implement"];
  assert.equal(entry.value, 80);
  assert.deepEqual(entry.history, [{ at: "2026-03-01T00:00:00Z", from: 85, to: 80, why: "costUsd median 1.3 over 12 stories" }]);
  assert.deepEqual(readTuner(root), {
    trial: { key: "contextAct.implement", from: 85, to: 80, at: "2026-03-01T00:00:00Z", baseline: { successShare: 11 / 12, medianCost: 2, meanRounds: 13 / 12 } },
    blocked: [],
    lastAt: "2026-03-01T00:00:00Z",
  });
});

test("applying no action changes nothing", () => {
  const root = repoWith();

  applyTune(root, { kind: "none" }, NONE, "2026-03-01T00:00:00Z");

  assert.deepEqual(readTuner(root), NONE);
});

// `count` stories merged one a day after the trial's `at` (2026-02-28), the first `failed` of them with a failed review; all run 1.3x over on cost.
function trialStories(count: number, failed = 0): StoryInput[] {
  const variance = JSON.stringify({ costUsd: 1.3, reviewRounds: 1, fixAttempts: 1, minutes: 1 });
  return Array.from({ length: count }, (_, i) => {
    const rounds = i < failed ? "review_rounds: 1\n" : "";
    const day = String(i + 1).padStart(2, "0");
    return { initiative: "init", id: `t${i}`, mergedAt: `2026-03-${day}T00:00:00Z`, text: `---\nstatus: merged\n${rounds}variance: ${variance}\n---\n\n## Outcome\n` };
  });
}

function trialRows(count: number, cost: number): TelemetryRow[] {
  return Array.from({ length: count }, (_, i) => ({ at: "2026-03-01T00:00:00Z", initiative: "init", story: `t${i}`, turnCostUsd: cost }) as TelemetryRow);
}

const KEY = "contextAct.implement";
const TUNED = { [KEY]: 80 };
const TRIAL_AT = "2026-02-28T00:00:00Z";
// A trial that moved the setting 85 -> 80 from stories where 3 of 4 passed first time, cost $2 and rounds averaged 1.25.
const TRIAL: TunerState = { trial: { key: KEY, from: 85, to: 80, at: TRIAL_AT, baseline: { successShare: 0.75, medianCost: 2, meanRounds: 1.25 } }, blocked: [], lastAt: TRIAL_AT };

// A repo with the trial applied: the tuning file holds 80 (one history entry) and the tuner file the open trial.
function trialRepo(): string {
  const root = repoWith();
  setTuning(root, KEY, 80, "costUsd median 1.3 over 12 stories", TRIAL_AT);
  writeTuner(root, TRIAL);
  return root;
}

function history(root: string): Array<{ from: number; to: number }> {
  return JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")).settings[KEY].history;
}

test("a trial stays open until 12 stories have merged after it", () => {
  // Act + Assert: 11 stories, even though the gap would start a new trial on its own, nothing changes
  assert.deepEqual(planTune(trialStories(MIN_STORIES - 1), TRIAL, trialRows(11, 1), TUNED), { kind: "none" });
});

test("a trial is kept when success holds and cost drops, and a keep does not stop a new trial from starting", () => {
  // Arrange: all 12 passed first time (1 >= 0.75), median cost $1 against $2
  const root = trialRepo();
  const input = trialStories(12);
  const rows = trialRows(12, 1);
  const action = planTune(input, TRIAL, rows, TUNED);
  assert.deepEqual(action, { kind: "keep", key: KEY });

  // Act
  applyTune(root, action, TRIAL, "2026-03-13T00:00:00Z");

  // Assert: the trial is cleared, the setting stays at 80 and the change time is the trial's, so the same stories can start the next trial
  const after = readTuner(root);
  assert.deepEqual(after, { trial: null, blocked: [], lastAt: TRIAL_AT });
  assert.equal(history(root).length, 1);
  const next = planTune(input, after, rows, TUNED);
  assert.equal(next.kind === "start" && next.key, KEY);
  assert.equal(next.kind === "start" && next.to, 75);
});

test("a trial is kept when success holds and rounds drop even with no cost to compare", () => {
  // Arrange: baseline had 1.25 rounds and no cost; all 12 passed first time with one round each
  const state: TunerState = { ...TRIAL, trial: { ...TRIAL.trial!, baseline: { successShare: 0.75, medianCost: null, meanRounds: 1.25 } } };

  // Act + Assert
  assert.deepEqual(planTune(trialStories(12), state, [], TUNED), { kind: "keep", key: KEY });
});

test("a trial is rolled back when success drops, even if cost fell", () => {
  // Arrange: 4 of 12 failed review (0.67 < 0.75) while the median cost fell to $1
  const root = trialRepo();
  const action = planTune(trialStories(12, 4), TRIAL, trialRows(12, 1), TUNED);
  assert.equal(action.kind, "rollback");

  // Act
  applyTune(root, action, TRIAL, "2026-03-13T00:00:00Z");

  // Assert: the old value is back with a second history entry, the direction is blocked and the rollback counts as a change
  const entry = JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")).settings[KEY];
  assert.equal(entry.value, 85);
  assert.deepEqual(history(root).map(({ from, to }) => ({ from, to })), [{ from: 85, to: 80 }, { from: 80, to: 85 }]);
  assert.deepEqual(readTuner(root), { trial: null, blocked: [{ key: KEY, direction: -1, at: "2026-03-13T00:00:00Z" }], lastAt: "2026-03-13T00:00:00Z" });
});

test("a rollback drops blocks that have expired from the tuner file", () => {
  // Arrange: an old block on another key with 24 stories merged since, and a trial that fails
  const old = { key: "implementCycles", direction: -1 as const, at: "2026-01-01T00:00:00Z" };
  const state: TunerState = { ...TRIAL, blocked: [old] };
  const root = trialRepo();
  const input = [...stories(24), ...trialStories(12, 4)];
  const action = planTune(input, state, trialRows(12, 1), TUNED);

  // Act
  applyTune(root, action, state, "2026-03-13T00:00:00Z");

  // Assert: only the new block is on file
  assert.deepEqual(readTuner(root).blocked, [{ key: KEY, direction: -1, at: "2026-03-13T00:00:00Z" }]);
});

test("a trial that improves nothing is rolled back, and a null cost never counts as improved", () => {
  // Arrange: success holds at 1 but rounds stay at the baseline's 1, and cost is equal or missing
  const state: TunerState = { ...TRIAL, trial: { ...TRIAL.trial!, baseline: { successShare: 1, medianCost: 2, meanRounds: 1 } } };

  // Act + Assert: equal cost, then no telemetry at all
  assert.equal(planTune(trialStories(12), state, trialRows(12, 2), TUNED).kind, "rollback");
  assert.equal(planTune(trialStories(12), state, [], TUNED).kind, "rollback");
});

test("a rollback blocks its direction until 24 stories have merged after it", () => {
  // Arrange: blocked just before the stories; 23 stories later the setting is still off limits, 24 later it is free
  const state: TunerState = { trial: null, blocked: [{ key: KEY, direction: -1, at: TRIAL_AT }], lastAt: TRIAL_AT };
  const pick = (count: number) => {
    const action = planTune(trialStories(count), state, trialRows(count, 2));
    return action.kind === "start" ? action.key : action.kind;
  };

  // Act + Assert
  assert.equal(pick(23), "implementCycles");
  assert.equal(pick(24), KEY);
});

test("a hand-edited value drops the trial without a rollback and with a warning", (t: TestContext) => {
  // Arrange: the file says 90, not the trial's 80
  const root = trialRepo();
  setTuning(root, KEY, 90, "by hand", "2026-03-02T00:00:00Z");
  const warn = t.mock.method(console, "warn", () => {});
  const action = planTune(trialStories(12), TRIAL, trialRows(12, 1), { [KEY]: 90 });
  assert.equal(action.kind, "drop");

  // Act
  applyTune(root, action, TRIAL, "2026-03-13T00:00:00Z");

  // Assert: the value is left alone, nothing is blocked, the trial is gone and someone was told
  assert.equal(JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")).settings[KEY].value, 90);
  assert.deepEqual(readTuner(root), { trial: null, blocked: [], lastAt: TRIAL_AT });
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /contextAct\.implement/);
});

// A tuning file whose protected entries have shapes the tuner knows nothing about (extra fields, odd values).
const PROTECTED_ENTRIES = {
  verify: { value: "npm test", note: "set by hand", history: [{ at: "2026-01-01T00:00:00Z", from: "npm run check", to: "npm test" }] },
  mergeGate: { value: "ci-green", extra: { nested: [1, 2, 3] } },
  costCap: { value: 5.5, max: 10 },
};

// The raw serialized entries for the protected keys, so any change at all shows, including key order.
function protectedEntries(root: string): Record<string, string> {
  const settings = JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")).settings;
  return Object.fromEntries(Object.keys(PROTECTED_ENTRIES).map((key) => [key, JSON.stringify(settings[key])]));
}

test("every nudge key is tunable and none is protected", () => {
  const keys = Object.values(NUDGES).flat().map((nudge) => nudge.key);
  assert.ok(keys.length > 0);
  for (const key of keys) {
    assert.ok(tunableFor(key), `${key} is not tunable`);
    assert.equal(isProtected(key), false, `${key} is protected`);
  }
});

test("protected entries in the tuning file stay byte-identical through start, keep and rollback", () => {
  // Arrange: a tuning file that already holds verify, mergeGate and costCap entries
  const root = repoWith();
  mkdirSync(dirname(join(root, TUNING_FILE)), { recursive: true });
  writeFileSync(join(root, TUNING_FILE), `${JSON.stringify({ settings: PROTECTED_ENTRIES }, null, 2)}\n`);
  const before = protectedEntries(root);
  const start = planTune(costRun(OVER), NONE, costRows(12));
  assert.equal(start.kind, "start");

  // Act + Assert: the start writes the tuned key and leaves the protected ones alone
  applyTune(root, start, NONE, "2026-03-01T00:00:00Z");
  assert.equal(JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")).settings[KEY].value, 80);
  assert.deepEqual(protectedEntries(root), before);

  // Act + Assert: a keep leaves them alone
  applyTune(root, { kind: "keep", key: KEY }, readTuner(root), "2026-03-13T00:00:00Z");
  assert.deepEqual(protectedEntries(root), before);

  // Act + Assert: a rollback moves the tuned key back and still leaves them alone
  applyTune(root, { kind: "rollback", key: KEY, from: 80, to: 85, why: "worse", blocked: [] }, readTuner(root), "2026-03-14T00:00:00Z");
  assert.equal(JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")).settings[KEY].value, 85);
  assert.deepEqual(protectedEntries(root), before);
});
