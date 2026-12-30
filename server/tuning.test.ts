import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { MEMORY_DIR } from "./memory";
import { TUNING_FILE, readTuning, revertTuning, setTuning, tunableFor, tunedReviewRounds, tuningProblem } from "./tuning";

function repoWith(content?: string): string {
  const root = mkdtempSync(join(tmpdir(), "tuning-"));
  if (content !== undefined) {
    mkdirSync(dirname(join(root, TUNING_FILE)), { recursive: true });
    writeFileSync(join(root, TUNING_FILE), content);
  }
  return root;
}

function settings(values: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) out[key] = { default: 3, value, history: [] };
  return JSON.stringify({ settings: out });
}

test("the file lives in the memory dir", () => {
  assert.equal(TUNING_FILE, join(MEMORY_DIR, "tuning.json"));
});

test("a missing file gives no overrides and no warnings", () => {
  assert.deepEqual(readTuning(repoWith()), { overrides: {}, warnings: [] });
});

test("valid values become overrides and a key without a value does not", () => {
  const root = repoWith(
    JSON.stringify({
      settings: {
        reviewRounds: { default: 3, min: 1, max: 5, step: 1, value: 2, history: [] },
        "reviewMode.srv": { default: "full", value: "light" },
        "contextAct.implement": { default: 85, value: 90 },
        implementCycles: { default: 6, value: 4 },
        "profile.fix": { default: "x", value: "cheap-fixer" },
        "contextAct.plan": { default: 85 },
      },
    }),
  );
  assert.deepEqual(readTuning(root), {
    overrides: {
      reviewRounds: 2,
      "reviewMode.srv": "light",
      "contextAct.implement": 90,
      implementCycles: 4,
      "profile.fix": "cheap-fixer",
    },
    warnings: [],
  });
});

test("bad JSON or a wrong shape warns and gives no overrides", () => {
  for (const content of ["{not json", "[]", JSON.stringify({ settings: [] }), JSON.stringify({})]) {
    const result = readTuning(repoWith(content));
    assert.deepEqual(result.overrides, {}, content);
    assert.equal(result.warnings.length, 1, content);
    assert.match(result.warnings[0], /tuning/i);
  }
});

test("out-of-bounds, off-step, bad choice and wrong-type values are ignored with a warning", () => {
  const bad: Record<string, unknown> = {
    reviewRounds: 6,
    "contextAct.review": 77,
    "contextAct.plan": 100,
    implementCycles: 2.5,
    "reviewMode.srv": "medium",
    "profile.plan": "",
  };
  const result = readTuning(repoWith(settings(bad)));
  assert.deepEqual(result.overrides, {});
  assert.equal(result.warnings.length, Object.keys(bad).length);
  for (const key of Object.keys(bad)) assert.ok(result.warnings.some((w) => w.includes(key)), key);
});

test("reviewRounds 0 is ignored with a warning", () => {
  const result = readTuning(repoWith(settings({ reviewRounds: 0 })));
  assert.deepEqual(result.overrides, {});
  assert.match(result.warnings.join("\n"), /reviewRounds/);
});

test("protected and unknown keys are ignored and flagged while valid ones still apply", () => {
  const result = readTuning(
    repoWith(settings({ verify: 1, "costCap.story": 5, mergeGate: "off", bogus: 1, "contextAct.nope": 80, reviewRounds: 4 })),
  );
  assert.deepEqual(result.overrides, { reviewRounds: 4 });
  assert.equal(result.warnings.length, 5);
  assert.ok(result.warnings.some((w) => w.includes("verify") && /protected/i.test(w)));
  assert.ok(result.warnings.some((w) => w.includes("costCap.story") && /protected/i.test(w)));
  assert.ok(result.warnings.some((w) => w.includes("mergeGate") && /protected/i.test(w)));
  assert.ok(result.warnings.some((w) => w.includes("bogus") && /unknown/i.test(w)));
  assert.ok(result.warnings.some((w) => w.includes("contextAct.nope") && /unknown/i.test(w)));
});

test("an entry that is not an object is flagged, not silently dropped", () => {
  // A hand edit like `"reviewRounds": 2` instead of `{ "value": 2 }`.
  const root = repoWith(JSON.stringify({ settings: { reviewRounds: 2, "profile.plan": null, "contextAct.review": { value: 80 } } }));

  const result = readTuning(root);

  assert.deepEqual(result.overrides, { "contextAct.review": 80 });
  assert.deepEqual(result.warnings, ["tuning reviewRounds ignored: not an object", "tuning profile.plan ignored: not an object"]);
});

function stored(root: string): { settings: Record<string, Record<string, unknown>> } {
  return JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8"));
}

test("setTuning refuses protected, unknown, out-of-bounds and reviewRounds below 1, and writes nothing", () => {
  const root = repoWith();
  const refused: [string, number | string][] = [
    ["verify", 1],
    ["costCap.story", 5],
    ["bogus", 1],
    ["contextAct.nope", 80],
    ["reviewRounds", 6],
    ["reviewRounds", 0],
    ["contextAct.plan", 77],
    ["reviewMode.srv", "medium"],
  ];
  for (const [key, value] of refused) {
    assert.throws(() => setTuning(root, key, value, "why", "2026-01-01T00:00:00Z"), new RegExp(key.replace(".", "\\.")), key);
  }
  assert.deepEqual(readTuning(root), { overrides: {}, warnings: [] });
});

test("setTuning writes code bounds, the value and a history entry, and creates the memory dir", () => {
  const root = repoWith();
  setTuning(root, "reviewRounds", 2, "reviews converge fast", "2026-01-01T00:00:00Z");
  assert.deepEqual(stored(root).settings.reviewRounds, {
    default: 3,
    min: 1,
    max: 5,
    step: 1,
    value: 2,
    history: [{ at: "2026-01-01T00:00:00Z", from: 3, to: 2, why: "reviews converge fast" }],
  });
  assert.deepEqual(readTuning(root), { overrides: { reviewRounds: 2 }, warnings: [] });
});

test("a second set appends history from the previous value and keeps other keys", () => {
  const root = repoWith(
    JSON.stringify({ settings: { implementCycles: { default: 6, value: 4, history: [] }, "reviewMode.srv": { default: "full", value: "light" } } }),
  );
  setTuning(root, "reviewRounds", 2, "first", "t1");
  setTuning(root, "reviewRounds", 4, "second", "t2");
  const { settings } = stored(root);
  assert.deepEqual(settings.reviewRounds.history, [
    { at: "t1", from: 3, to: 2, why: "first" },
    { at: "t2", from: 2, to: 4, why: "second" },
  ]);
  assert.equal(settings.reviewRounds.value, 4);
  assert.equal(settings.implementCycles.value, 4);
  assert.deepEqual(readTuning(root).overrides, { reviewRounds: 4, implementCycles: 4, "reviewMode.srv": "light" });
});

test("setTuning writes choice and id keys without int bounds", () => {
  const root = repoWith();
  setTuning(root, "reviewMode.srv", "light", "small diffs", "t1");
  setTuning(root, "profile.fix", "cheap-fixer", "cheaper", "t2");
  assert.deepEqual(readTuning(root), { overrides: { "reviewMode.srv": "light", "profile.fix": "cheap-fixer" }, warnings: [] });
  assert.equal(stored(root).settings["reviewMode.srv"].default, "full");
});

test("profileHighRisk is an id tunable for implement, review and fix, not plan", () => {
  for (const step of ["implement", "review", "fix"]) {
    assert.deepEqual(tunableFor(`profileHighRisk.${step}`), { kind: "id" });
    assert.equal(tuningProblem(`profileHighRisk.${step}`, "strong"), null);
  }
  // Plan has no diff yet, so it has no high-risk profile.
  assert.equal(tunableFor("profileHighRisk.plan"), null);
  assert.equal(tuningProblem("profileHighRisk.plan", "strong"), "unknown key");
});

test("a holdout story reads defaults: no overrides and the fallback review limit, while other arms still tune", () => {
  // Holdout runs on defaults so the tuner has a fair control group to compare against.
  const root = repoWith(settings({ reviewRounds: 2, implementCycles: 4 }));

  assert.deepEqual(readTuning(root, "holdout"), { overrides: {}, warnings: [] });
  assert.equal(tunedReviewRounds(root, 5, "holdout"), 5);
  // The same file still tunes a story on another arm or with no arm.
  assert.deepEqual(readTuning(root, "memory").overrides, { reviewRounds: 2, implementCycles: 4 });
  assert.equal(tunedReviewRounds(root, 5, "memory"), 2);
  assert.equal(tunedReviewRounds(root, 5), 2);
});

test("revertTuning with null clears the override and marks the history entry as a rollback", () => {
  // Arrange: a promoted profile on a repo
  const root = repoWith();
  setTuning(root, "profile.implement", "p_cheap", "promoted", "2026-01-01T00:00:00Z");
  // Act
  revertTuning(root, "profile.implement", null, "worse numbers", "2026-02-01T00:00:00Z");
  // Assert: no override is read, and the history says what was undone and why
  assert.equal(readTuning(root).overrides["profile.implement"], undefined);
  const history = JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")).settings["profile.implement"].history;
  assert.deepEqual(history[history.length - 1], { at: "2026-02-01T00:00:00Z", from: "p_cheap", to: null, why: "worse numbers", rollback: true });
});

test("revertTuning to a profile id sets it, and refuses an invalid id", () => {
  // Arrange: a promoted profile
  const root = repoWith();
  setTuning(root, "profile.implement", "p_cheap", "promoted", "2026-01-01T00:00:00Z");
  // Act: put an older profile back
  revertTuning(root, "profile.implement", "p_old", "worse", "2026-02-01T00:00:00Z");
  // Assert: it is in force, and a blank id is refused without changing it
  assert.equal(readTuning(root).overrides["profile.implement"], "p_old");
  assert.throws(() => revertTuning(root, "profile.implement", "  ", "worse", "2026-03-01T00:00:00Z"), /refused/);
  assert.equal(readTuning(root).overrides["profile.implement"], "p_old");
});
