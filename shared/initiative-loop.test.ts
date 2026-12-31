import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_LOOP_CONFIG, initiativeLoopSettings, PROFILE_STEPS } from "./initiative-loop";

const emptyProfiles = { plan: "", implement: "", review: "", fix: "" };

test("loop settings default every step profile to empty (Auto)", () => {
  assert.deepEqual(DEFAULT_LOOP_CONFIG.profiles, emptyProfiles);
  assert.deepEqual(PROFILE_STEPS, ["plan", "implement", "review", "fix"]);
  assert.equal(DEFAULT_LOOP_CONFIG.subagentCycles, true);
});

test("stored loop settings without profiles or maxRetries still parse, with the defaults", () => {
  const parsed = initiativeLoopSettings.schema.parse({ parallel: 2, reviewRounds: 3, maxFixes: 3 });
  assert.deepEqual(parsed, {
    parallel: 2,
    reviewRounds: 3,
    maxFixes: 3,
    maxRetries: 2,
    stuckTurns: 8,
    holdFrom: null,
    holdUntil: null,
    profiles: emptyProfiles,
    subagentCycles: true,
    managerPush: true,
    alerts: { ntfyTopicUrl: "", host: true },
  });
});

test("loop settings default `alerts` to { ntfyTopicUrl: \"\", host: true }, and keep a stored topic URL", () => {
  // Arrange and act: nothing stored, then a stored ntfy topic without a host flag.
  const stored = initiativeLoopSettings.schema.parse({ alerts: { ntfyTopicUrl: "https://ntfy.sh/mine" } });
  // Assert: ntfy off and host notification on by default; a stored URL survives.
  assert.deepEqual(DEFAULT_LOOP_CONFIG.alerts, { ntfyTopicUrl: "", host: true });
  assert.deepEqual(stored.alerts, { ntfyTopicUrl: "https://ntfy.sh/mine", host: true });
});

test("stuckTurns defaults to 8, parses within 3..30, and rejects 2 and 31", () => {
  assert.equal(DEFAULT_LOOP_CONFIG.stuckTurns, 8);
  assert.equal(initiativeLoopSettings.schema.parse({}).stuckTurns, 8);
  assert.equal(initiativeLoopSettings.schema.parse({ stuckTurns: 3 }).stuckTurns, 3);
  assert.equal(initiativeLoopSettings.schema.parse({ stuckTurns: 30 }).stuckTurns, 30);
  assert.equal(initiativeLoopSettings.schema.safeParse({ stuckTurns: 2 }).success, false);
  assert.equal(initiativeLoopSettings.schema.safeParse({ stuckTurns: 31 }).success, false);
});

test("the loop config's route ladder is unset by default, keeps an explicit [] and takes a list of profiles", () => {
  // Unset means the built-in default ladder; an explicit [] turns routing off.
  assert.equal(DEFAULT_LOOP_CONFIG.routeLadder, undefined);
  assert.deepEqual(initiativeLoopSettings.schema.parse({ routeLadder: [] }).routeLadder, []);
  assert.deepEqual(initiativeLoopSettings.schema.parse({ routeLadder: ["cheap", "strong"] }).routeLadder, ["cheap", "strong"]);
});
