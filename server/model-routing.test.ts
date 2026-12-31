import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { materializeProfile, type AgentProfile } from "../shared/agent-profiles";
import { defaultRouteLadder, neighbourFor, promotionFor, routeTrialFor, type ControlOutcome, type TrialOutcome } from "./model-routing";

const keys = Array.from({ length: 1000 }, (_, i) => `agent-memory/S${i}`);

test("routeTrialFor is stable per key", () => {
  // A rerun of a story must land in the same trial, or its outcome is attributed to the wrong model.
  for (const key of keys.slice(0, 50)) assert.deepEqual(routeTrialFor(key), routeTrialFor(key));
});

test("routeTrialFor trials about 40% of stories, 10% per step and 5% per direction, Plan only cheaper", () => {
  // One draw per story: each story has at most one trialled step, so outcomes are attributed cleanly.
  const count = new Map<string, number>();
  for (const key of keys) {
    const trial = routeTrialFor(key);
    if (!trial) continue;
    for (const name of [trial.step, `${trial.step}/${trial.dir}`]) count.set(name, (count.get(name) ?? 0) + 1);
  }
  for (const step of ["plan", "implement", "review", "fix"]) {
    const n = count.get(step) ?? 0;
    assert.ok(n >= 70 && n <= 130, `${step} got ${n} of 1000`);
    // A stronger Plan can't be promoted, so Plan has no stronger trials: all its 10% is cheaper.
    if (step === "plan") {
      assert.equal(count.get("plan/stronger") ?? 0, 0);
      continue;
    }
    for (const dir of ["cheaper", "stronger"]) {
      const d = count.get(`${step}/${dir}`) ?? 0;
      assert.ok(d >= 30 && d <= 70, `${step}/${dir} got ${d} of 1000`);
    }
  }
});

test("routeTrialFor leaves most stories without a trial", () => {
  const none = keys.filter((key) => routeTrialFor(key) === null).length;
  assert.ok(none >= 540 && none <= 660, `${none} of 1000 had no trial`);
});

const profile = (id: string, provider: string, model: string): AgentProfile => ({ id, name: id, provider, model });
const profiles = [
  profile("claude-low", "claude", "claude-haiku-5-5"),
  profile("cursor-mid", "cursor", "composer-2.5"),
  profile("claude-mid", "claude", "claude-sonnet-5-5"),
  profile("claude-high", "claude", "claude-opus-5-5"),
];
const ladder = ["claude-low", "cursor-mid", "claude-mid", "claude-high"];
const on = (id: string) => materializeProfile(profiles.find((p) => p.id === id) as AgentProfile);

test("neighbourFor steps one same-provider rung down or up", () => {
  assert.equal(neighbourFor(ladder, profiles, on("claude-mid"), "cheaper")?.id, "claude-low");
  assert.equal(neighbourFor(ladder, profiles, on("claude-mid"), "stronger")?.id, "claude-high");
});

test("neighbourFor skips rungs of another provider", () => {
  // The run keeps one provider, so the cursor rung between the two Claude ones must not be picked.
  assert.equal(neighbourFor(ladder, profiles, on("claude-low"), "stronger")?.id, "claude-mid");
});

test("neighbourFor gives null at the ends of the ladder", () => {
  assert.equal(neighbourFor(ladder, profiles, on("claude-low"), "cheaper"), null);
  assert.equal(neighbourFor(ladder, profiles, on("claude-high"), "stronger"), null);
});

test("neighbourFor gives null when the current config is off the ladder", () => {
  assert.equal(neighbourFor(ladder, profiles, { provider: "claude/claude-fable-5-1" }, "stronger"), null);
});

test("neighbourFor gives null when the neighbour's family is excluded", () => {
  assert.equal(neighbourFor(ladder, profiles, on("claude-mid"), "stronger", "claude"), null);
  assert.equal(neighbourFor(ladder, profiles, on("claude-mid"), "stronger", "xai")?.id, "claude-high");
});

test("defaultRouteLadder lists host profiles cheapest first per provider and skips models the host lacks", () => {
  // Listed out of price order, with a model off the default ladder, so only the ladder can set the order.
  const host = [
    profile("c-opus", "claude", "claude-opus-5-5"),
    profile("x-grok", "cursor", "grok-4.7"),
    profile("c-other", "claude", "claude-fable-5-1"),
    profile("c-haiku", "claude", "claude-haiku-5-5"),
    profile("x-composer", "cursor", "composer-2.5"),
  ];
  // Claude sonnet and cursor opus are missing on this host, so those rungs drop out.
  assert.deepEqual(defaultRouteLadder(host), ["c-haiku", "c-opus", "x-composer", "x-grok"]);
});

test("defaultRouteLadder is empty when no host profile matches", () => {
  assert.deepEqual(defaultRouteLadder([profile("o", "openai", "gpt-5")]), []);
  assert.deepEqual(defaultRouteLadder([]), []);
});

const FROM = "claude/claude-sonnet-5-5";
const trial = (over: Partial<TrialOutcome> = {}): TrialOutcome => ({ dir: "cheaper", profile: "claude-low", from: FROM, success: true, costRatio: 0.8, extraRounds: 0, highRisk: false, ...over });
const control = (over: Partial<ControlOutcome> = {}): ControlOutcome => ({ success: true, costRatio: 1, extraRounds: 0, highRisk: false, ...over });
const many = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));

test("promotionFor promotes a cheaper profile that succeeds as often at a lower cost", () => {
  const got = promotionFor("implement", many(10, () => trial()), many(20, () => control()), FROM);
  assert.equal(got?.key, "profile.implement");
  assert.equal(got?.profile, "claude-low");
  assert.match(got?.why ?? "", /10 trials/);
});

test("promotionFor does not promote a cheaper profile whose success is worse", () => {
  const trials = many(10, (i) => trial({ success: i > 2 }));
  assert.equal(promotionFor("implement", trials, many(20, () => control()), FROM), null);
});

test("promotionFor needs 10 trials", () => {
  assert.equal(promotionFor("implement", many(9, () => trial()), many(20, () => control()), FROM), null);
});

test("promotionFor ignores trials made against an older default", () => {
  const trials = [...many(5, () => trial()), ...many(5, () => trial({ from: "claude/claude-haiku-5-5" }))];
  assert.equal(promotionFor("implement", trials, many(20, () => control()), FROM), null);
});

test("promotionFor promotes a stronger profile on high-risk paths with clearly fewer rounds", () => {
  const trials = many(10, () => trial({ dir: "stronger", profile: "claude-high", highRisk: true, extraRounds: 1 }));
  const controls = many(10, () => control({ highRisk: true, extraRounds: 2 }));
  const got = promotionFor("review", trials, controls, FROM);
  assert.equal(got?.key, "profileHighRisk.review");
  assert.equal(got?.profile, "claude-high");
});

test("promotionFor does not promote a stronger profile when the drop is small", () => {
  const trials = many(10, (i) => trial({ dir: "stronger", profile: "claude-high", highRisk: true, extraRounds: i < 4 ? 1 : 2 }));
  const controls = many(10, () => control({ highRisk: true, extraRounds: 2 }));
  assert.equal(promotionFor("review", trials, controls, FROM), null);
});

test("promotionFor needs 10 stronger trials, and 10 of them on high-risk paths", () => {
  const controls = many(10, () => control({ highRisk: true, extraRounds: 2 }));
  const better = (n: number, risky: (i: number) => boolean) => many(n, (i) => trial({ dir: "stronger", profile: "claude-high", highRisk: risky(i), extraRounds: 0 }));
  // 9 high-risk trials, otherwise clearly better: too few.
  assert.equal(promotionFor("review", better(9, () => true), controls, FROM), null);
  // 10 stronger trials but only 9 on high-risk paths: still too few.
  assert.equal(promotionFor("review", better(10, (i) => i > 0), controls, FROM), null);
  // 10 on high-risk paths: promotes.
  assert.equal(promotionFor("review", better(10, () => true), controls, FROM)?.key, "profileHighRisk.review");
});

test("promotionFor never promotes a stronger Plan", () => {
  const trials = many(10, () => trial({ dir: "stronger", profile: "claude-high", highRisk: true, extraRounds: 0 }));
  assert.equal(promotionFor("plan", trials, many(10, () => control({ highRisk: true, extraRounds: 3 })), FROM), null);
});

test("model-routing.ts compares providers by value, with no `provider ===` check", () => {
  // The acceptance grep: matching or filtering on a provider literal would hard-code one provider into routing.
  const source = readFileSync(new URL("./model-routing.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /provider ===/);
});
