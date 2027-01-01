import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { TelemetryRow } from "./context-telemetry";
import type { ActivityEntry, CardView, CoverageSnapshot, TrailNode } from "../shared/control-room";
import type { VerifyRun } from "../shared/verify";
import { agentLogText, buildStoryView, resolveAgentLog, storyTrail, type StoryViewDeps } from "./story-view";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "story-view-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OUTCOME = "## Outcome\n\n### Review round 1\n- Missing test for the empty state\n";

function story(meta: Record<string, string>, body = OUTCOME) {
  return { id: "V1", meta: { id: "V1", title: "Add a thing", ...meta }, body };
}

function worktree(plan: string) {
  mkdirSync(join(dir, ".harness"), { recursive: true });
  writeFileSync(join(dir, ".harness", "state.md"), `# Story\n\n## Plan\n${plan}\n\n## Cycles\n- [ ] one\n`);
  return dir;
}

const entry = (at: string, text: string): ActivityEntry => ({ at, who: "loop", text, story: "V1" });
const states = (trail: TrailNode[]) => trail.map((node) => `${node.key}:${node.state}`);

test("the reviewed node reads \"Second review · <name>\" while a second Review runs, and notes the recorded sha and skip", () => {
  const running = storyTrail(
    story({ status: "reviewing", step: "review", round: "1", second_review: "Business planner", worktree: worktree("Plan.") }),
    { activity: [], live: "unknown" },
  );
  assert.equal(running[2].label, "Second review · Business planner (round 1)");

  const plain = storyTrail(story({ status: "reviewing", step: "review", round: "1" }), { activity: [], live: "unknown" });
  assert.equal(plain[2].label, "Reviewed (round 1)");

  const done = storyTrail(
    story({ status: "implementing", step: "verify", second_review_sha: "abcdef1234567890", second_review_profile: "Business planner" }),
    { activity: [], live: "unknown" },
  );
  assert.match(done[2].detail ?? "", /Second review: Business planner at abcdef1/);
  assert.match(done[2].detail ?? "", /Missing test for the empty state/);

  const skipped = storyTrail(
    story({ status: "implementing", step: "verify", second_review_skipped: "same model as Review (opus)" }),
    { activity: [], live: "unknown" },
  );
  assert.match(skipped[2].detail ?? "", /Second review skipped: same model as Review .opus./);
});

test("an implementing story in round 2 is done through Planned, current at Implemented, the rest todo", () => {
  // Arrange: plan in the worktree, a round 1 review that failed, activity for the approval.
  const wt = worktree("Build the thing in two steps.");
  const activity = [entry("2026-12-09T09:00:00.000Z", "You approved V1's plan")];

  // Act
  const trail = storyTrail(
    story({ status: "implementing", step: "implement", round: "2", step_started_at: "2026-12-09T11:00:00.000Z", worktree: wt }),
    { activity, live: "unknown" },
  );

  // Assert: states, the current node's round and start, the approval time, and the details.
  assert.deepEqual(states(trail), ["planned:done", "implemented:current", "reviewed:todo", "verified:todo", "pr:todo", "ci:todo", "merged:todo", "live:todo"]);
  const [planned, implemented, reviewed] = trail;
  assert.equal(implemented.label, "Implemented (round 2)");
  assert.equal(implemented.round, 2);
  assert.equal(implemented.at, "2026-12-09T11:00:00.000Z");
  assert.equal(planned.at, "2026-12-09T09:00:00.000Z");
  assert.match(planned.detail ?? "", /Build the thing in two steps\./);
  assert.match(reviewed.detail ?? "", /Missing test for the empty state/);
  assert.equal(trail[4].at, null);
  assert.equal(JSON.stringify(trail).includes("cost"), false);
});

test("a merged story is done through Merged with merged_at, and Live follows the live state", () => {
  // Arrange
  const meta = { status: "merged", pr: "7", merged_at: "2026-12-10T08:00:00.000Z", ci: "" };
  const activity = [
    entry("2026-12-09T01:00:00.000Z", "Plan started V1"),
    entry("2026-12-09T02:00:00.000Z", "Implement started V1"),
    entry("2026-12-09T03:00:00.000Z", "Implement started V1"),
    entry("2026-12-09T04:00:00.000Z", "Review started V1"),
    entry("2026-12-10T07:00:00.000Z", "Loop opened PR #7 for V1"),
  ];

  // Act
  const live = storyTrail(story(meta), { activity, live: "live" });
  const notLive = storyTrail(story(meta), { activity, live: "not-live" });

  // Assert
  assert.deepEqual(states(live), ["planned:done", "implemented:done", "reviewed:done", "verified:done", "pr:done", "ci:done", "merged:done", "live:done"]);
  assert.equal(live[0].at, "2026-12-09T01:00:00.000Z");
  assert.equal(live[1].at, "2026-12-09T03:00:00.000Z");
  assert.equal(live[2].at, "2026-12-09T04:00:00.000Z");
  assert.equal(live[4].at, "2026-12-10T07:00:00.000Z");
  assert.equal(live[5].at, "2026-12-10T07:00:00.000Z");
  assert.equal(live[6].at, "2026-12-10T08:00:00.000Z");
  assert.equal(notLive[7].state, "todo");
  assert.equal(notLive[6].state, "done");
});

test("a story blocked with block_kind ci marks CI failed and shows the CI state", () => {
  // Arrange: PR open, CI failing, the loop gave up.
  const trail = storyTrail(
    story({ status: "blocked", blocked_from: "pr-open", block_kind: "ci", ci: "failing", pr: "7", blocked_at: "2026-12-10T09:00:00.000Z" }),
    { activity: [], live: "unknown" },
  );

  // Assert
  assert.deepEqual(states(trail), ["planned:done", "implemented:done", "reviewed:done", "verified:current", "pr:done", "ci:failed", "merged:todo", "live:todo"]);
  assert.equal(trail[5].at, "2026-12-10T09:00:00.000Z");
  assert.match(trail[5].detail ?? "", /failing/);
});

const run = (sha: string, ok: boolean) => ({ sha, ok });
const verifyStates = (trail: TrailNode[]) => states(trail.slice(2, 5));

test("Verified sits between Reviewed and PR: current while the PR is open and unverified", () => {
  const trail = storyTrail(story({ status: "pr-open", pr: "7" }), { activity: [], live: "unknown", verifyRuns: [] });
  assert.deepEqual(verifyStates(trail), ["reviewed:done", "verified:current", "pr:done"]);
  assert.equal(trail[3].label, "Verified");
});

test("Verified is done with the short SHA when verify passed at the verified commit, and the PR stays done", () => {
  const trail = storyTrail(
    story({ status: "pr-open", pr: "7", verify: "passed", verify_sha: "abc1234def", verified_sha: "abc1234def" }),
    { activity: [], live: "unknown", verifyRuns: [run("abc1234def", true)] },
  );
  assert.deepEqual(verifyStates(trail), ["reviewed:done", "verified:done", "pr:done"]);
  assert.equal(trail[3].detail, "abc1234");
});

test("Verified says how many times it was re-verified when more than one run passed", () => {
  const trail = storyTrail(
    story({ status: "pr-open", pr: "7", verify: "passed", verify_sha: "fff9999aaa", verified_sha: "fff9999aaa" }),
    { activity: [], live: "unknown", verifyRuns: [run("aaa1111", true), run("bbb2222", true), run("fff9999aaa", true), run("ccc3333", false)] },
  );
  assert.equal(trail[3].detail, "fff9999\nre-verified 2 times");
});

test("Verified says 1 time, not 1 times, after a single re-verify, and carries when the head was verified", () => {
  const trail = storyTrail(
    story({ status: "pr-open", pr: "7", verify: "passed", verify_sha: "fff9999aaa", verified_sha: "fff9999aaa", verified_at: "2026-12-01T10:00:00.000Z" }),
    { activity: [], live: "unknown", verifyRuns: [run("aaa1111", true), run("fff9999aaa", true)] },
  );
  assert.equal(trail[3].detail, "fff9999\nre-verified 1 time");
  assert.equal(trail[3].at, "2026-12-01T10:00:00.000Z");
});

test("Verified is current again when the verified commit is not the one being verified", () => {
  const trail = storyTrail(
    story({ status: "pr-open", pr: "7", verify: "passed", verify_sha: "new2222", verified_sha: "old1111" }),
    { activity: [], live: "unknown", verifyRuns: [run("old1111", true)] },
  );
  assert.equal(trail[3].state, "current");
});

test("Verified is failed when verify failed", () => {
  const trail = storyTrail(
    story({ status: "blocked", blocked_from: "pr-open", block_kind: "ci", verify: "failed", verify_sha: "abc1234def", pr: "7" }),
    { activity: [], live: "unknown", verifyRuns: [run("abc1234def", false)] },
  );
  assert.equal(trail[3].state, "failed");
});

// ---- buildStoryView ----

function fixture(id: string, meta: Record<string, string>, body = OUTCOME) {
  const stories = join(dir, "repo", ".harness", "initiatives", "alpha", "phases", "1-first", "stories");
  mkdirSync(stories, { recursive: true });
  const head = Object.entries({ id, title: `Title of ${id}`, ...meta }).map(([k, v]) => `${k}: ${v}`).join("\n");
  writeFileSync(join(stories, `${id}.md`), `---\n${head}\n---\n\n${body}`);
}

function snapshotFor(id: string) {
  const coverage = join(dir, "repo", ".harness", "initiatives", "alpha", "coverage");
  mkdirSync(coverage, { recursive: true });
  const s: CoverageSnapshot = {
    version: 1, storyId: id, writtenAt: "2026-12-10T00:00:00.000Z", headSha: "abc", base: null, map: null, reason: null,
    files: [
      { path: "src/a.ts", code: true, pct: 50, untestedChanged: 3 },
      { path: "src/b.ts", code: true, pct: 100, untestedChanged: 0 },
    ],
    tests: { passed: 4, total: 5 }, untestedChanged: 3,
  };
  writeFileSync(join(coverage, `${id}.json`), JSON.stringify(s));
}

const CARD = { key: "k", kind: "ci-gave-up", sentence: "CI gave up on S2." } as unknown as CardView;

function deps(overrides: Partial<StoryViewDeps> = {}): StoryViewDeps {
  return {
    repo: join(dir, "repo"),
    initiative: "alpha",
    id: "S2",
    numstat: async () => null,
    worktreeNumstat: async () => null,
    live: async () => "unknown",
    activity: () => [],
    card: () => null,
    ...overrides,
  };
}

function fixtures() {
  fixture("S0", { status: "merged" });
  fixture("S1", { status: "merged", pr: "5", merged_at: "2026-12-08T00:00:00.000Z", merge_commit: "cafe1234", cost_usd: "9.99" });
  fixture("S2", { status: "pr-open", pr: "7", depends_on: "S1", discovered_from: "S0", worktree: join(dir, "wt"), base: "origin/main", cost_usd: "9.99", deploy_key: "SECRET-MARKER" });
  fixture("S3", { status: "todo", discovered_from: "S2" });
  snapshotFor("S2");
  snapshotFor("S1");
}

test("file rows carry pct from coverage; an open story's page has lineage, outcome, worktree files with untested counts, its card and a cost-free trace", async () => {
  // Arrange
  fixtures();
  const calls: string[] = [];

  // Act
  const view = await buildStoryView(deps({
    worktreeNumstat: async (wt, base) => {
      calls.push(`${wt}|${base}`);
      return [{ path: "src/a.ts", added: 10, removed: 2 }, { path: "docs/x.md", added: 1, removed: 0 }];
    },
    card: (ref) => (ref.storyId === "S2" && ref.initiative === "alpha" ? CARD : null),
    activity: () => [entry("2026-12-10T07:00:00.000Z", "Loop opened PR #7 for V1")],
  }));

  // Assert
  assert.ok(!("notFound" in view));
  if ("notFound" in view) return;
  assert.equal(view.header.id, "S2");
  assert.equal(view.header.title, "Title of S2");
  assert.equal(view.header.pr, 7);
  assert.deepEqual(calls, [`${join(dir, "wt")}|origin/main`]);
  assert.deepEqual(view.lineage.dependsOn, [{ id: "S1", title: "Title of S1" }]);
  assert.deepEqual(view.lineage.discoveredFrom, { id: "S0", title: "Title of S0" });
  assert.deepEqual(view.lineage.discovered, [{ id: "S3", title: "Title of S3" }]);
  assert.match(view.outcome.entries[0].title, /Review round 1/);
  assert.deepEqual(view.files, [
    { path: "src/a.ts", added: 10, removed: 2, untested: 3, pct: 50 },
    { path: "docs/x.md", added: 1, removed: 0, untested: null, pct: null },
  ]);
  assert.equal(view.card, CARD);
  assert.equal(view.trail.length, 8);
  assert.match(view.trace, /S2/);
  assert.match(view.trace, /Title of S2/);
  assert.match(view.trace, /PR #7/);
  const all = JSON.stringify(view);
  for (const banned of ["9.99", "cost", "SECRET-MARKER", "deploy_key"]) assert.equal(all.toLowerCase().includes(banned.toLowerCase()), false, banned);
});

test("a merged story's files come from its merge commit numstat, and a missing snapshot leaves untested null", async () => {
  // Arrange
  fixtures();
  const calls: string[] = [];

  // Act
  const view = await buildStoryView(deps({
    id: "S1",
    numstat: async (repo, commit) => {
      calls.push(`${repo}|${commit}`);
      return [{ path: "src/b.ts", added: 4, removed: null }];
    },
    worktreeNumstat: async () => assert.fail("a merged story must not read a worktree"),
  }));

  // Assert
  assert.ok(!("notFound" in view));
  if ("notFound" in view) return;
  assert.deepEqual(calls, [`${join(dir, "repo")}|cafe1234`]);
  assert.deepEqual(view.files, [{ path: "src/b.ts", added: 4, removed: null, untested: 0, pct: 100 }]);
  assert.equal(view.card, null);
  assert.deepEqual(view.lineage.dependsOn, []);
  assert.equal(view.lineage.discoveredFrom, null);
});

test("an unknown story id answers notFound in plain words", async () => {
  // Arrange
  fixtures();

  // Act
  const view = await buildStoryView(deps({ id: "V99" }));

  // Assert
  assert.deepEqual(view, { notFound: "V99 isn't in this initiative" });
});

// Cycle 14: the agent log.
const message = (type: string, text: string, timestamp: string) => ({ item: { type, text }, timestamp });

test("agentLogText turns timeline entries into one text line each and skips entries it cannot read", () => {
  // Arrange: an agent message, a finished shell call, a running edit, and junk
  const entries = [
    message("assistant_message", "Planning the change", "2026-12-09T10:00:00.000Z"),
    { item: { type: "tool_call", status: "completed", detail: { type: "shell", command: "npm test" } }, timestamp: "2026-12-09T10:01:00.000Z" },
    { item: { type: "tool_call", status: "running", detail: { type: "edit", filePath: "src/a.ts" } }, timestamp: "2026-12-09T10:02:00.000Z" },
    "junk",
    { item: null },
  ];

  // Act
  const text = agentLogText(entries);

  // Assert
  assert.equal(
    text,
    ["10:00:00 Planning the change", "10:01:00 Ran npm test (completed)", "10:02:00 Edited src/a.ts (running)"].join("\n"),
  );
});

test("resolveAgentLog reads the last 50 entries of the story's own agent, falls back to the conflict fixer, and says why when not connected", async () => {
  // Arrange: S1 has an agent, S2 only a conflict fixer; the fake tail records the agent it was asked for
  const repo = dir;
  const stories = join(repo, ".harness", "initiatives", "alpha", "phases", "1-first", "stories");
  mkdirSync(stories, { recursive: true });
  writeFileSync(join(stories, "S1.md"), "---\nid: S1\ntitle: One\nstatus: implementing\nagent: agent-own\n---\n");
  writeFileSync(join(stories, "S2.md"), "---\nid: S2\ntitle: Two\nstatus: blocked\nconflict_fixer: agent-fixer\n---\n");
  const asked: Array<[string, number]> = [];
  const tail = async (agent: string, options: { limit: number }) => {
    asked.push([agent, options.limit]);
    return { entries: [message("assistant_message", `from ${agent}`, "2026-12-09T10:00:00.000Z")], error: null };
  };
  const base = { repos: [repo], repo, initiative: "alpha" };

  // Act
  const own = await resolveAgentLog({ ...base, story: "S1", tail });
  const fixer = await resolveAgentLog({ ...base, story: "S2", tail });
  const offline = await resolveAgentLog({ ...base, story: "S1", tail: null });
  const stranger = await resolveAgentLog({ ...base, repo: "/elsewhere", story: "S1", tail });
  const dotted = await resolveAgentLog({ ...base, story: "../S1", tail });

  // Assert
  assert.deepEqual(own, { text: "10:00:00 from agent-own", disabled: null });
  assert.deepEqual(fixer, { text: "10:00:00 from agent-fixer", disabled: null });
  assert.deepEqual(asked, [["agent-own", 50], ["agent-fixer", 50]]);
  assert.deepEqual(offline, { text: null, disabled: "Not connected — open the Control Room from Paseo" });
  assert.equal(stranger, null);
  assert.equal(dotted, null);
});

test("an open story with a live worktree and no snapshot gets file pct from the worktree's coverage", async () => {
  // Arrange: S2 has a worktree but no snapshot yet
  fixtures();
  rmSync(join(dir, "repo", ".harness", "initiatives", "alpha", "coverage", "S2.json"), { force: true });
  const asked: string[] = [];

  // Act
  const view = await buildStoryView(deps({
    worktreeNumstat: async () => [{ path: "src/a.ts", added: 10, removed: 2 }],
    liveCoverage: async (wt, base) => {
      asked.push(`${wt}|${base}`);
      return [{ path: "src/a.ts", code: true, pct: 40, untestedChanged: 2 }];
    },
  }));

  // Assert
  assert.ok(!("notFound" in view));
  if ("notFound" in view) return;
  assert.deepEqual(asked, [`${join(dir, "wt")}|origin/main`]);
  assert.deepEqual(view.files, [{ path: "src/a.ts", added: 10, removed: 2, untested: 2, pct: 40 }]);
});

test("the story page lists Verify runs newest first with commands, failing tail, flaky tests, root causes, out-of-scope files and the coverage link, and no cost", async () => {
  // Arrange: one failed run with everything, one older passed run with only the required fields
  fixtures();
  const failed: VerifyRun = {
    sha: "abc1234def5678", tree: "t1", ok: false, reason: null, storyId: "S2", trigger: "pr-open", base: "origin/main", at: "2026-12-10T10:00:00.000Z",
    commands: [{ cmd: "npm test", exit: 1, ms: 4200, tail: "FAIL src/a.test.ts" }, { cmd: "npm run typecheck", exit: 0, ms: 900, tail: "" }],
    scope: { outOfScope: ["src/other.ts"], explained: [] },
    testorch: { flaky: ["a flaky one"], groups: [{ cause: "missing mock", tests: ["t1", "t2"] }], failed: 2 },
    coverage: "/api/coverage?story=S2",
  };
  const passed: VerifyRun = {
    sha: "0011223344aabb", tree: "t0", ok: true, reason: null, storyId: "S2", trigger: "pr-open", base: "origin/main", at: "2026-12-10T09:00:00.000Z",
    commands: [{ cmd: "npm test", exit: 0, ms: 3000, tail: "" }], scope: "off",
  };
  const asked: string[] = [];

  // Act: the reader returns newest first, as the store does
  const view = await buildStoryView(deps({ verifyRuns: (initiativeDir, id) => {
    asked.push(`${initiativeDir}|${id}`);
    return [failed, passed];
  } }));

  // Assert
  assert.ok(!("notFound" in view));
  if ("notFound" in view) return;
  assert.deepEqual(asked, [`${join(dir, "repo", ".harness", "initiatives", "alpha")}|S2`]);
  assert.deepEqual(view.verify, [
    {
      sha: "abc1234", trigger: "pr-open", at: "2026-12-10T10:00:00.000Z", ok: false, reason: null,
      commands: [{ cmd: "npm test", exit: 1, ms: 4200, tail: "FAIL src/a.test.ts" }, { cmd: "npm run typecheck", exit: 0, ms: 900, tail: "" }],
      outOfScope: ["src/other.ts"],
      flaky: ["a flaky one"], groups: [{ cause: "missing mock", tests: ["t1", "t2"] }],
      coverage: "/api/coverage?story=S2",
    },
    {
      sha: "0011223", trigger: "pr-open", at: "2026-12-10T09:00:00.000Z", ok: true, reason: null,
      commands: [{ cmd: "npm test", exit: 0, ms: 3000, tail: "" }],
      outOfScope: [], flaky: [], groups: [], coverage: null,
    },
  ]);
  assert.ok(!/cost|usd/i.test(JSON.stringify(view.verify)));
});

test("the story's decisions come newest last with kind, by and why, and recordPath is the record folder when it exists", async () => {
  // Arrange: S2 has three lines out of order, another story has one, and an old line has no kind.
  fixtures();
  const activity = [
    { at: "2026-12-03T00:00:00.000Z", who: "loop", text: "S2 merged", story: "S2", kind: "merge", by: "policy", why: "the PR merged" },
    { at: "2026-12-01T00:00:00.000Z", who: "you", text: "You approved the plan", story: "S2", kind: "plan", by: "you", why: "looks right" },
    { at: "2026-12-02T00:00:00.000Z", who: "loop", text: "Old line", story: "S2" },
    { at: "2026-12-02T12:00:00.000Z", who: "loop", text: "Other story", story: "S3", kind: "plan", by: "policy", why: "x" },
  ] as StoryViewDeps["activity"] extends () => infer R ? R : never;

  // Act
  const withRecord = await buildStoryView(deps({ activity: () => activity, recordPath: () => "/home/me/.orchestrator/stories/repo/alpha/S2" }));
  const without = await buildStoryView(deps({ activity: () => activity, recordPath: () => null }));

  // Assert
  assert.ok(!("notFound" in withRecord) && !("notFound" in without));
  if ("notFound" in withRecord || "notFound" in without) return;
  assert.deepEqual(withRecord.decisions.map((d) => [d.kind, d.by, d.text, d.why]), [
    ["plan", "you", "You approved the plan", "looks right"],
    ["note", "loop", "Old line", ""],
    ["merge", "policy", "S2 merged", "the PR merged"],
  ]);
  assert.equal(withRecord.recordPath, "/home/me/.orchestrator/stories/repo/alpha/S2");
  assert.equal(without.recordPath, null);
});

test("the view's attention holds only that story's items: a blocked story with an advisor line gets exactly its two, blocked first", async () => {
  // Arrange: S2 is blocked and used the advisor; another story has an alert.
  fixture("S2", { status: "blocked", block_cause: "same-test-failing", blocked_at: "2026-12-05T00:00:00.000Z" });
  const activity = [
    { at: "2026-12-04T00:00:00.000Z", who: "loop", text: "Asked the advisor", story: "S2", kind: "advisor", by: "loop", why: "stuck" },
    { at: "2026-12-04T01:00:00.000Z", who: "loop", text: "Paged you", story: "S3", kind: "alert", by: "loop", why: "stuck" },
  ] as ReturnType<StoryViewDeps["activity"]>;

  // Act
  const view = await buildStoryView(deps({ activity: () => activity }));

  // Assert
  assert.ok(!("notFound" in view));
  if ("notFound" in view) return;
  assert.deepEqual(view.attention.map((i) => [i.story.id, i.kind]), [["S2", "blocked"], ["S2", "advisor"]]);
});

const stepEnd = (step: string, durationMs?: number): TelemetryRow => ({
  at: "2026-12-09T10:00:00.000Z", agentId: "a1", provider: "claude", step, used: null, max: null, event: "step.end",
  story: "V1", initiative: "init", outcome: "done", ...(durationMs === undefined ? {} : { durationMs }),
});
const durations = (trail: TrailNode[]) => trail.slice(0, 3).map((node) => node.durationMs);

test("the trail sums each step's durationMs onto Planned, Implemented and Reviewed", () => {
  // Arrange: implement ran in two rounds and a cycle; fix counts as implementing; two reviews.
  const steps = [stepEnd("plan", 60_000), stepEnd("implement", 100_000), stepEnd("implement", 200_000), stepEnd("fix", 5_000), stepEnd("review", 30_000), stepEnd("review", 12_000), stepEnd("verify", 99_000)];

  // Act
  const trail = storyTrail(story({ status: "reviewing", step: "review", round: "2" }), { activity: [], live: "unknown", steps });

  // Assert: verify has no trail node of its own, so it is not summed anywhere.
  assert.deepEqual(durations(trail), [60_000, 305_000, 42_000]);
  assert.equal(trail[3].durationMs, null);
});

test("a step with no durationMs, or no rows at all, leaves the duration unknown (null, never zero)", () => {
  // Arrange / Act
  const oldRows = storyTrail(story({ status: "reviewing", step: "review" }), { activity: [], live: "unknown", steps: [stepEnd("plan"), stepEnd("implement", 7_000)] });
  const none = storyTrail(story({ status: "reviewing", step: "review" }), { activity: [], live: "unknown" });

  // Assert: only the node with a recorded duration has one.
  assert.deepEqual(durations(oldRows), [null, 7_000, null]);
  assert.deepEqual(durations(none), [null, null, null]);
});

const turnRow = (step: string, toolMs?: { name: string; ms: number }[], event: "turn" | "turn.stopped" = "turn", toolMsUnavailable?: string): TelemetryRow => ({
  at: "2026-12-09T10:00:00.000Z", agentId: "a1", provider: "claude", step, used: null, max: null, event,
  story: "V1", initiative: "init", ...(toolMs ? { toolMs } : {}), ...(toolMsUnavailable ? { toolMsUnavailable } : {}),
});
const slow = (trail: TrailNode[]) => trail.slice(0, 3).map((node) => node.slowTools);

test("the trail lists each node's 3 slowest tool calls, longest first, folding fix into Implemented", () => {
  // Arrange: implement spans two turns and a fix turn; review has a stopped turn; a step.end row must not leak in.
  const rows = [
    turnRow("plan", [{ name: "Read", ms: 300 }]),
    turnRow("implement", [{ name: "Bash", ms: 130_000 }, { name: "Edit", ms: 80 }]),
    turnRow("implement", [{ name: "Grep", ms: 2_000 }, { name: "Bash", ms: 9_000 }]),
    turnRow("fix", [{ name: "Read", ms: 500 }], "turn.stopped"),
    turnRow("review", [{ name: "Bash", ms: 4_000 }], "turn.stopped"),
    turnRow("verify", [{ name: "Bash", ms: 999_000 }]),
    stepEnd("implement", 100_000),
  ];

  // Act
  const trail = storyTrail(story({ status: "reviewing", step: "review" }), { activity: [], live: "unknown", steps: rows });

  // Assert: verify has no node; Implemented keeps only its top 3 of 5 calls.
  assert.deepEqual(slow(trail), [
    [{ name: "Read", ms: 300 }],
    [{ name: "Bash", ms: 130_000 }, { name: "Bash", ms: 9_000 }, { name: "Grep", ms: 2_000 }],
    [{ name: "Bash", ms: 4_000 }],
  ]);
  assert.equal(trail[3].slowTools, null);
});

test("a node with no toolMs on any turn row, or no rows at all, has null slowTools", () => {
  // Arrange / Act
  const noTimes = storyTrail(story({ status: "reviewing", step: "review" }), { activity: [], live: "unknown", steps: [turnRow("plan"), turnRow("implement", [{ name: "Bash", ms: 50 }])] });
  const none = storyTrail(story({ status: "reviewing", step: "review" }), { activity: [], live: "unknown" });

  // Assert
  assert.deepEqual(slow(noTimes), [null, [{ name: "Bash", ms: 50 }], null]);
  assert.deepEqual(slow(none), [null, null, null]);
});

test("a node whose turn rows are marked not available says so, and still lists real timings from other rows", () => {
  // Arrange: plan has only a marked Gemini turn; implement has a marked turn and a timed one; review has none.
  const rows = [
    turnRow("plan", undefined, "turn", "gemini"),
    turnRow("implement", undefined, "turn", "gemini"),
    turnRow("implement", [{ name: "Bash", ms: 9_000 }]),
  ];

  // Act
  const trail = storyTrail(story({ status: "reviewing", step: "review" }), { activity: [], live: "unknown", steps: rows });

  // Assert
  assert.deepEqual(slow(trail), [null, [{ name: "Bash", ms: 9_000 }], null]);
  assert.deepEqual(trail.slice(0, 3).map((n) => n.slowToolsUnavailable), [["gemini"], ["gemini"], undefined]);
});

test("the story view reads durations through the telemetry reader", async () => {
  // Arrange: a one-story initiative on disk.
  const repo = join(dir, "repo");
  const phaseDir = join(repo, ".harness", "initiatives", "init", "phases", "p1", "stories");
  mkdirSync(phaseDir, { recursive: true });
  writeFileSync(join(phaseDir, "V1.md"), "---\nid: V1\ntitle: Add a thing\nstatus: reviewing\nstep: review\n---\n");
  let asked: { initiative: string; story: string } | null = null;

  // Act
  const view = await buildStoryView({
    repo, initiative: "init", id: "V1", numstat: async () => null, worktreeNumstat: async () => null, live: async () => "unknown",
    activity: () => [], card: () => null, snapshot: () => null, verifyRuns: () => [], recordPath: () => null,
    telemetry: async (initiative, id) => { asked = { initiative, story: id }; return [stepEnd("plan", 90_000)]; },
  });

  // Assert
  assert.deepEqual(asked, { initiative: "init", story: "V1" });
  assert.ok(!("notFound" in view));
  if (!("notFound" in view)) assert.equal(view.trail[0].durationMs, 90_000);
});

test("the view reads the activity log once, however many sections use it", async () => {
  // Arrange
  fixture("S2", { status: "blocked", block_cause: "idle", blocked_at: "2026-12-05T00:00:00.000Z" });
  let reads = 0;

  // Act
  await buildStoryView(deps({ activity: () => { reads += 1; return []; } }));

  // Assert
  assert.equal(reads, 1);
});
