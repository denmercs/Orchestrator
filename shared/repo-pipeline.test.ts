import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_PHASES, type PipelineConfig } from "./pipeline";
import { DEFAULT_UI_GLOBS } from "./runtime-evidence";
import { DEFAULT_FEATURE_MAP } from "./feature-map";
import { AGENT_CLI_IDS } from "../server/agent-clis";
import { applyRepoPipeline, expectedResultOf, featureMapOf, HOST_CLI_IDS, knownMistakesOf, lintOf, parseRepoPipeline, relatedStoryOf, REPO_PIPELINE_FILE, reviewModeOf, rulesOf, secondReviewOf, SC7_PHASE_LINE, subtractLineOf, uiGlobsOf, verifyOf } from "./repo-pipeline";

const host: PipelineConfig = {
  enabled: true,
  phases: DEFAULT_PHASES,
  reviewRounds: 3,
  maxFixes: 3,
  closeOnMerge: true,
  sources: [],
};

test("no override keeps the host config", () => {
  assert.equal(applyRepoPipeline(host, null), host);
});

test("a repo overrides one phase and the limits, the rest stays", () => {
  const { override, error } = parseRepoPipeline(
    JSON.stringify({
      phases: { plan: { then: "auto" }, review: { extras: [{ name: "security-review", source: "installed" }] } },
      reviewRounds: 5,
    }),
  );
  assert.equal(error, null);
  const merged = applyRepoPipeline(host, override);
  assert.equal(merged.phases.find((p) => p.id === "plan")?.then, "auto");
  assert.deepEqual(merged.phases.find((p) => p.id === "review")?.extras, [{ name: "security-review", source: "installed" }]);
  assert.equal(merged.phases.find((p) => p.id === "implement")?.then, "auto");
  assert.equal(merged.reviewRounds, 5);
  assert.equal(merged.maxFixes, 3);
});

test("a handoff the phase does not allow keeps the host's", () => {
  const { override } = parseRepoPipeline(JSON.stringify({ phases: { done: { then: "auto" } } }));
  assert.equal(applyRepoPipeline(host, override).phases.find((p) => p.id === "done")?.then, "merge");
});

test("bad JSON or a bad shape gives a reason and no override", () => {
  assert.notEqual(parseRepoPipeline("{nope").error, null);
  assert.notEqual(parseRepoPipeline(JSON.stringify({ reviewRounds: 99 })).error, null);
  assert.deepEqual(parseRepoPipeline(""), { override: null, error: null });
});

test("a repo sets a profile per phase, so each phase runs its own model", () => {
  const { override } = parseRepoPipeline(
    JSON.stringify({ phases: { plan: { profile: "opus" }, implement: { profile: "sonnet" } } }),
  );
  const merged = applyRepoPipeline(host, override);
  assert.equal(merged.phases.find((p) => p.id === "plan")?.profile, "opus");
  assert.equal(merged.phases.find((p) => p.id === "implement")?.profile, "sonnet");
  assert.equal(merged.phases.find((p) => p.id === "review")?.profile, undefined);
});

test("testingSkill takes true, false or a path inside the repo", () => {
  for (const value of [true, false, ".orchestrator/testing.md", "docs/testing/SKILL.md"]) {
    const { override, error } = parseRepoPipeline(JSON.stringify({ testingSkill: value }));
    assert.equal(error, null, String(value));
    assert.equal(override?.testingSkill, value);
  }
});

test("testingSkill rejects paths outside the repo and empty strings", () => {
  for (const value of ["/etc/testing.md", "~/testing.md", "../other/SKILL.md", "docs/../../x.md", "C:\\x.md", "", 3]) {
    const { override, error } = parseRepoPipeline(JSON.stringify({ testingSkill: value }));
    assert.equal(override, null, String(value));
    assert.match(error ?? "", /testingSkill/);
  }
});

test("reviewMode takes full or light and is off by default", () => {
  for (const value of ["full", "light"] as const) {
    const { override, error } = parseRepoPipeline(JSON.stringify({ reviewMode: value }));
    assert.equal(error, null, value);
    assert.equal(reviewModeOf(override), value);
  }
  for (const value of ["lite", true, 1]) {
    const { override, error } = parseRepoPipeline(JSON.stringify({ reviewMode: value }));
    assert.equal(override, null, String(value));
    assert.match(error ?? "", /^reviewMode: /, String(value));
  }
  assert.equal(reviewModeOf(null), "full");
  assert.equal(reviewModeOf(parseRepoPipeline(JSON.stringify({ reviewRounds: 3 })).override), "full");
  // A repo-only setting: it doesn't change the merged host config.
  const { override } = parseRepoPipeline(JSON.stringify({ reviewMode: "light" }));
  assert.deepEqual(applyRepoPipeline(host, override), { ...host, phases: host.phases });
});

test("knownMistakes is on by default and off only for false", () => {
  assert.equal(knownMistakesOf(null), true);
  assert.equal(knownMistakesOf(parseRepoPipeline(JSON.stringify({ reviewRounds: 3 })).override), true);
  const on = parseRepoPipeline(JSON.stringify({ knownMistakes: true }));
  assert.equal(on.error, null);
  assert.equal(knownMistakesOf(on.override), true);
  const off = parseRepoPipeline(JSON.stringify({ knownMistakes: false }));
  assert.equal(off.error, null);
  assert.equal(knownMistakesOf(off.override), false);
  const bad = parseRepoPipeline(JSON.stringify({ knownMistakes: "no" }));
  assert.equal(bad.override, null);
  assert.match(bad.error ?? "", /^knownMistakes: /);
});

test("rules takes bare kit rule names, and rulesOf is empty without the key", () => {
  const { override, error } = parseRepoPipeline(JSON.stringify({ rules: ["frontend-engineering", "react-patterns"] }));
  assert.equal(error, null);
  assert.deepEqual(rulesOf(override), ["frontend-engineering", "react-patterns"]);
  assert.deepEqual(rulesOf(null), []);
  assert.deepEqual(rulesOf(parseRepoPipeline(JSON.stringify({ reviewRounds: 2 })).override), []);
});

test("rules rejects anything that is not a bare rule name", () => {
  for (const value of ["../x", "a/b", "X.mdc"]) {
    const { override, error } = parseRepoPipeline(JSON.stringify({ rules: [value] }));
    assert.equal(override, null, value);
    assert.match(error ?? "", /rules\.0/);
  }
});

test("uiGlobs takes a custom list or false, and true or no key means the default list", () => {
  const parse = (file: object) => parseRepoPipeline(JSON.stringify(file));
  // Arrange and act: each setting a repo can write
  const custom = parse({ uiGlobs: ["**/*.astro"] });
  const off = parse({ uiGlobs: false });
  // Assert: the custom list replaces the default, false turns the check off
  assert.equal(custom.error, null);
  assert.deepEqual(uiGlobsOf(custom.override), ["**/*.astro"]);
  assert.equal(off.error, null);
  assert.equal(uiGlobsOf(off.override), false);
  // Assert: absent, true and no file at all keep the default
  assert.deepEqual(uiGlobsOf(null), DEFAULT_UI_GLOBS);
  assert.deepEqual(uiGlobsOf(parse({ reviewRounds: 2 }).override), DEFAULT_UI_GLOBS);
  assert.deepEqual(uiGlobsOf(parse({ uiGlobs: true }).override), DEFAULT_UI_GLOBS);
});

test("uiGlobs rejects an empty list", () => {
  const { override, error } = parseRepoPipeline(JSON.stringify({ uiGlobs: [] }));
  assert.equal(override, null);
  assert.match(error ?? "", /uiGlobs/);
});

test("appUrl is read from the file", () => {
  const { override, error } = parseRepoPipeline(JSON.stringify({ appUrl: "http://localhost:4321" }));
  assert.equal(error, null);
  assert.equal(override?.appUrl, "http://localhost:4321");
});

test("featureMap takes a path inside the repo, and no key means the default map", () => {
  const parse = (file: object) => parseRepoPipeline(JSON.stringify(file));
  // Arrange and act: a repo that names its own map
  const custom = parse({ featureMap: "docs/behaviors.md" });
  // Assert: the override is accepted and returned
  assert.equal(custom.error, null);
  assert.equal(featureMapOf(custom.override), "docs/behaviors.md");
  // Assert: no file, or a file without the key, keeps the default
  assert.equal(featureMapOf(null), DEFAULT_FEATURE_MAP);
  assert.equal(featureMapOf(parse({ reviewRounds: 2 }).override), DEFAULT_FEATURE_MAP);
});

test("featureMap rejects paths outside the repo", () => {
  for (const value of ["../x.md", "/x.md"]) {
    const { override, error } = parseRepoPipeline(JSON.stringify({ featureMap: value }));
    assert.equal(override, null);
    assert.match(error ?? "", /featureMap/);
  }
});

test("a valid verify block round-trips", () => {
  // Arrange: every verify key set
  const verify = { commands: ["npm run typecheck", "npm test"], install: "npm ci", timeoutMinutes: 30, scope: "warn", githubStatus: true };
  const { override, error } = parseRepoPipeline(JSON.stringify({ verify }));
  assert.equal(error, null);
  assert.deepEqual(override?.verify, verify);
});

test("verify.parallel defaults to 1, accepts 2 and refuses 0 and 9", () => {
  // Arrange + Act: parse a verify block with each count
  const parallelOf = (parallel?: number) => verifyOf(parseRepoPipeline(JSON.stringify({ verify: { commands: ["x"], ...(parallel === undefined ? {} : { parallel }) } })).override)?.parallel;
  // Assert: absent is 1, 2 is kept, and 0 or 9 refuses the whole file naming the key
  assert.equal(parallelOf(), 1);
  assert.equal(parallelOf(2), 2);
  for (const parallel of [0, 9]) {
    const { override, error } = parseRepoPipeline(JSON.stringify({ verify: { commands: ["x"], parallel } }));
    assert.equal(override, null, String(parallel));
    assert.match(error ?? "", /verify\.parallel/, String(parallel));
  }
});

test("a file with only today's keys still parses unchanged", () => {
  const file = { autoMerge: true, reviewMode: "light", maxFixes: 2 };
  const { override, error } = parseRepoPipeline(JSON.stringify(file));
  assert.equal(error, null);
  assert.deepEqual(override, file);
});

test("a bad verify block is refused with an error naming the key", () => {
  // Arrange: each row breaks one rule; strict means a typo fails instead of being ignored
  const bad: [string, unknown, RegExp][] = [
    ["empty commands", { commands: [] }, /verify\.commands/],
    ["blank command", { commands: ["  "] }, /verify\.commands\.0/],
    ["21 commands", { commands: Array.from({ length: 21 }, () => "x") }, /verify\.commands/],
    ["misspelt key", { commands: ["x"], timeout: 5 }, /Unrecognized key.*timeout/],
    ["blank install", { commands: ["x"], install: "  " }, /verify\.install/],
    ["non-boolean githubStatus", { commands: ["x"], githubStatus: "yes" }, /verify\.githubStatus/],
    ["0 minutes", { commands: ["x"], timeoutMinutes: 0 }, /verify\.timeoutMinutes/],
    ["121 minutes", { commands: ["x"], timeoutMinutes: 121 }, /verify\.timeoutMinutes/],
    ["unknown scope", { commands: ["x"], scope: "loose" }, /verify\.scope/],
  ];
  // Act + Assert: the whole file is refused and the error names the offending key
  for (const [name, verify, message] of bad) {
    const { override, error } = parseRepoPipeline(JSON.stringify({ verify }));
    assert.equal(override, null, name);
    assert.match(error ?? "", message, name);
  }
});

test("verifyOf is null without a verify block and fills defaults on a minimal one", () => {
  // Assert: absent means null, so callers can tell "no verify commands" from a default
  assert.equal(verifyOf(null), null);
  assert.equal(verifyOf(parseRepoPipeline(JSON.stringify({ autoMerge: true })).override), null);
  // A minimal block gets the defaults; given values are kept
  const minimal = parseRepoPipeline(JSON.stringify({ verify: { commands: ["npm test"] } })).override;
  assert.deepEqual(verifyOf(minimal), { commands: ["npm test"], timeoutMinutes: 20, scope: "strict", githubStatus: false, parallel: 1 });
  const given = parseRepoPipeline(
    JSON.stringify({ verify: { commands: ["a"], install: "npm ci", timeoutMinutes: 5, scope: "off", githubStatus: true } }),
  ).override;
  assert.deepEqual(verifyOf(given), { commands: ["a"], install: "npm ci", timeoutMinutes: 5, scope: "off", githubStatus: true, parallel: 1 });
});

test("a valid secondReview block round-trips, alone and with verify", () => {
  const secondReview = { paths: ["server/**", "shared/*.ts"], profile: "careful" };
  const verify = { commands: ["npm test"] };
  const alone = parseRepoPipeline(JSON.stringify({ secondReview }));
  assert.equal(alone.error, null);
  assert.deepEqual(secondReviewOf(alone.override), secondReview);
  const both = parseRepoPipeline(JSON.stringify({ verify, secondReview }));
  assert.equal(both.error, null);
  assert.deepEqual(both.override, { verify, secondReview });
});

test("secondReviewOf is null when the repo has no block", () => {
  assert.equal(secondReviewOf(null), null);
  assert.equal(secondReviewOf(parseRepoPipeline(JSON.stringify({ autoMerge: true })).override), null);
});

test("a bad secondReview block is refused with an error naming the key", () => {
  // Arrange: each row breaks one rule; paths must stay inside the repo, strict refuses typos
  const bad: [string, unknown, RegExp][] = [
    ["path outside the repo", { paths: ["../x"], profile: "p" }, /secondReview\.paths\.0: must be a path inside the repo/],
    ["absolute path", { paths: ["/etc"], profile: "p" }, /secondReview\.paths\.0/],
    ["no paths", { paths: [], profile: "p" }, /secondReview\.paths/],
    ["51 paths", { paths: Array.from({ length: 51 }, (_, i) => `d${i}/**`), profile: "p" }, /secondReview\.paths/],
    ["empty profile", { paths: ["a/**"], profile: "" }, /secondReview\.profile/],
    ["misspelt key", { paths: ["a/**"], profile: "p", profil: "q" }, /Unrecognized key.*profil/],
  ];
  // Act + Assert: the whole file is refused and the error names the offending key
  for (const [name, secondReview, message] of bad) {
    const { override, error } = parseRepoPipeline(JSON.stringify({ secondReview }));
    assert.equal(override, null, name);
    assert.match(error ?? "", message, name);
  }
});

test("this repo's own pipeline file parses and verifies with typecheck, test and deadcode", () => {
  // Reads the tracked file, so a bad edit to it fails here rather than in the server log
  const text = readFileSync(new URL(`../${REPO_PIPELINE_FILE}`, import.meta.url), "utf8");
  const { override, error } = parseRepoPipeline(text);
  assert.equal(error, null);
  assert.deepEqual(verifyOf(override)?.commands, ["npm run typecheck", "npm test", "npm run deadcode"]);
});

test("this repo's own pipeline file asks for a second Review on the loop and verify paths", () => {
  // Reads the tracked file, so dropping or mistyping the block fails here, not in a live loop
  const text = readFileSync(new URL(`../${REPO_PIPELINE_FILE}`, import.meta.url), "utf8");
  const { override, error } = parseRepoPipeline(text);
  assert.equal(error, null);
  assert.deepEqual(secondReviewOf(override), {
    paths: ["server/initiative-loop*.ts", "server/initiative-loop/**", "server/story-git.ts", "server/ci-watch.ts", "server/verify-*.ts", "shared/verify*.ts"],
    profile: "agent_profile_pc_business_planner",
  });
});

test("hosts.cli reads the deep and fast CLI choices", () => {
  const { override, error } = parseRepoPipeline('{"hosts":{"cli":{"deep":"claude/opus","fast":"codex/gpt-5"}}}');
  assert.equal(error, null);
  assert.deepEqual(override?.hosts, { cli: { deep: "claude/opus", fast: "codex/gpt-5" } });
  assert.equal(parseRepoPipeline('{"hosts":{"cli":{"fast":"cursor"}}}').error, null);
});

test("hosts.cli refuses an unknown CLI", () => {
  const { override, error } = parseRepoPipeline('{"hosts":{"cli":{"deep":"gemini/pro"}}}');
  assert.equal(override, null);
  assert.match(error ?? "", /hosts\.cli\.deep/);
});

test("the CLI ids shared validates against match the runner's", () => {
  assert.deepEqual([...HOST_CLI_IDS], [...AGENT_CLI_IDS]);
});

test("lintOf returns the repo's lint command, or null without one", () => {
  // Arrange and act: a pipeline that sets lint, one that does not, and no file at all
  const set = parseRepoPipeline(JSON.stringify({ lint: "npx biome check" }));
  // Assert
  assert.equal(set.error, null);
  assert.equal(lintOf(set.override), "npx biome check");
  assert.equal(lintOf(parseRepoPipeline(JSON.stringify({ autoMerge: true })).override), null);
  assert.equal(lintOf(null), null);
  // An empty command is refused rather than read as a lint command
  assert.notEqual(parseRepoPipeline(JSON.stringify({ lint: "  " })).error, null);
});

test("verifyOf carries the repo's lint command when set, and is unchanged without it", () => {
  // Arrange: the same verify block with and without a top-level lint
  const verify = { commands: ["npm test"] };
  const withLint = parseRepoPipeline(JSON.stringify({ lint: "npx biome check", verify })).override;
  const without = parseRepoPipeline(JSON.stringify({ verify })).override;
  // Assert: lint rides along when set; otherwise no lint key at all, so runs stay as they were
  assert.deepEqual(verifyOf(withLint), { commands: ["npm test"], lint: "npx biome check", timeoutMinutes: 20, scope: "strict", githubStatus: false, parallel: 1 });
  assert.deepEqual(verifyOf(without), { commands: ["npm test"], timeoutMinutes: 20, scope: "strict", githubStatus: false, parallel: 1 });
  assert.equal("lint" in (verifyOf(without) ?? {}), false);
});

test("subtractLine takes 0 to 1,000,000, and subtractLineOf falls back to the SC-7 line", () => {
  // Arrange and act: a set line, zero (gate off), and no key or no file
  const set = parseRepoPipeline(JSON.stringify({ subtractLine: 8000 }));
  const off = parseRepoPipeline(JSON.stringify({ subtractLine: 0 }));
  // Assert
  assert.equal(set.error, null);
  assert.equal(subtractLineOf(set.override), 8000);
  assert.equal(subtractLineOf(off.override), 0);
  assert.equal(subtractLineOf(parseRepoPipeline(JSON.stringify({ autoMerge: true })).override), SC7_PHASE_LINE);
  assert.equal(subtractLineOf(null), SC7_PHASE_LINE);
  // A negative or fractional line is refused rather than read
  assert.notEqual(parseRepoPipeline(JSON.stringify({ subtractLine: -1 })).error, null);
  assert.notEqual(parseRepoPipeline(JSON.stringify({ subtractLine: 1.5 })).error, null);
});

test("Expected result is on unless the repo sets expectedResult to false", () => {
  // Arrange + Act
  const off = parseRepoPipeline(JSON.stringify({ expectedResult: false }));
  const on = parseRepoPipeline(JSON.stringify({ expectedResult: true }));
  // Assert: false parses and turns the block off; absent, true, no file all leave it on
  assert.equal(off.error, null);
  assert.equal(expectedResultOf(off.override), false);
  assert.equal(expectedResultOf(on.override), true);
  assert.equal(expectedResultOf(parseRepoPipeline(JSON.stringify({ autoMerge: true })).override), true);
  assert.equal(expectedResultOf(null), true);
  // A non-boolean is refused rather than read
  assert.notEqual(parseRepoPipeline(JSON.stringify({ expectedResult: "no" })).error, null);
});

test("the related story block is on unless the repo sets relatedStory to false", () => {
  const off = parseRepoPipeline(JSON.stringify({ relatedStory: false }));

  assert.equal(off.error, null);
  assert.equal(relatedStoryOf(off.override), false);
  assert.equal(relatedStoryOf(parseRepoPipeline(JSON.stringify({ relatedStory: true })).override), true);
  assert.equal(relatedStoryOf(parseRepoPipeline(JSON.stringify({ autoMerge: true })).override), true);
  assert.equal(relatedStoryOf(null), true);
  assert.notEqual(parseRepoPipeline(JSON.stringify({ relatedStory: "no" })).error, null);
});
