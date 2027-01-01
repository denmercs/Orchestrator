import assert from "node:assert/strict";
import { test } from "node:test";
import { materializeProfile, type AgentProfile } from "../shared/agent-profiles";
import { reviewStepDown, seatLadder, seatSwitches, smallStory } from "./factory-seat-routing";

const profile = (id: string, provider: string, model: string): AgentProfile => ({ id, name: id, provider, model });
const profiles = [
  profile("c-sonnet", "claude", "claude-sonnet-5-5"),
  profile("c-opus", "claude", "claude-opus-5-5"),
  profile("cur-fast", "cursor", "composer-2.5"),
  profile("cur-opus", "cursor", "claude-opus-5-5"),
  profile("ag", "antigravity", "gemini"),
];
const on = (id: string) => materializeProfile(profiles.find((p) => p.id === id) as AgentProfile);

const state = (shape: string, files: string[], proof = "**Run:** `npm test`\n**Expect:** # fail 0") =>
  `## Plan\n\n**Shape:** ${shape} — why\n**Files:**\n${files.map((f) => `- \`${f}\``).join("\n")}\n\n## Proof\n\n${proof}\n`;

test("seat routing ladder keeps Claude rungs only, cheapest first", () => {
  // The host's cursor-provider Opus and Sonnet must never be routed to.
  assert.deepEqual(seatLadder(profiles), ["c-sonnet", "c-opus"]);
});

test("seat routing small story: docs-exempt Proof is small whatever the plan", () => {
  const text = state("feature", ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"], "**Exempt:** docs");
  assert.equal(smallStory(text), true);
});

test("seat routing small story: two files and a bugfix is small, two files and a feature is not", () => {
  assert.equal(smallStory(state("bugfix", ["a.ts", "b.ts"])), true);
  assert.equal(smallStory(state("feature", ["a.ts", "b.ts"])), false);
});

test("seat routing small story: five files is not small, and no plan is not small", () => {
  assert.equal(smallStory(state("bugfix", ["a", "b", "c", "d", "e"].map((n) => `${n}.ts`))), false);
  assert.equal(smallStory(""), false);
});

test("seat routing switches default all on and each off key turns off one", () => {
  assert.deepEqual(seatSwitches({}), { ladder: true, small: true, r2: true });
  assert.deepEqual(seatSwitches({ seat_route_ladder: "off" }), { ladder: false, small: true, r2: true });
  assert.deepEqual(seatSwitches({ seat_route_small: "off" }), { ladder: true, small: false, r2: true });
  assert.deepEqual(seatSwitches({ seat_route_r2: "off" }), { ladder: true, small: true, r2: false });
});

test("seat routing review step-down: r1 none, r2 opus to sonnet, bottom rung none", () => {
  const ladder = seatLadder(profiles);
  assert.equal(reviewStepDown(ladder, profiles, on("c-opus"), 1), null);
  assert.equal(reviewStepDown(ladder, profiles, on("c-opus"), 2)?.id, "c-sonnet");
  assert.equal(reviewStepDown(ladder, profiles, on("c-sonnet"), 2), null);
});
