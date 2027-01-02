import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { FALLBACK_AGENT_CONFIG, type AgentProfile } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { runnableSlices } from "../shared/factory";
import { readFactory } from "./factory-layout";
import { MANAGER_MODELS } from "./factory-manager";
import { runFactoryTick, seatPrompt, type TickPaseo } from "./factory-tick";
import type { PromptAnswer, SeatPrompt } from "./factory-prompts";
import { UNDO_GUARD } from "./factory-phases";
import { writeFrontmatter } from "./harness-layout";
import { createInitiativeLoop } from "./initiative-loop";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { loopRegistry, put, setup, type Known, fakePaseo, field, withStory, sliceLabels, cycles, testSlice, reviewSlice, OPEN, shipPorts, prAt, shipSlice } from "./factory-tick-fixtures";

describe("a slice with a workspace seats its agents there", () => {
  // Arrange helper: the slice sits in Paseo workspace wks_x, so every seat must go through the host, never a bare cwd.
  const inWorkspace = (state: string) => `${state}\nworkspace: wks_x`;

  test("the build step starts through the host", async () => {
    const ctx = setup(inWorkspace("agent: p-1"), "on", "build");
    withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done", cycles(false));
    const { paseo, created, started, workspaces } = fakePaseo({ "p-1": { status: "idle" } });
    const result = await runFactoryTick(ctx.root, paseo);
    assert.equal(result.kind, "restarted");
    assert.equal(started.length, 1);
    assert.equal(started[0].workspace, "wks_x");
    assert.equal(field(ctx.stateFile, "agent"), (result as { agent: string }).agent);
    assert.equal(created.length, 0);
    assert.equal(workspaces.length, 0);
  });

  test("the review step starts through the host", async () => {
    const { ctx } = reviewSlice("test-done", { entering: true });
    writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("\n---\n", "\nworkspace: wks_x\n---\n"));
    const { paseo, created, started, workspaces } = fakePaseo({ "i-1": { status: "idle" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
    assert.equal(started.length, 1);
    assert.equal(started[0].workspace, "wks_x");
    assert.equal(started[0].labels.seat, "reviewer");
    assert.equal(created.length, 0);
    assert.equal(workspaces.length, 0);
  });

  test("the QA seat starts through the host", async () => {
    const { ctx } = testSlice("implement-done", "");
    writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("\n---\n", "\nworkspace: wks_x\n---\n"));
    const { paseo, created, started, workspaces } = fakePaseo({ "i-1": { status: "idle" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
    assert.equal(started.length, 1);
    assert.equal(started[0].workspace, "wks_x");
    assert.equal(started[0].labels.seat, "qa");
    assert.equal(created.length, 0);
    assert.equal(workspaces.length, 0);
  });

  test("a slice with no workspace still starts through agents.create", async () => {
    const { ctx } = testSlice("implement-done", "");
    const { paseo, created, started } = fakePaseo({ "i-1": { status: "idle" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
    assert.equal(created.length, 1);
    assert.equal(started.length, 0);
  });
});

test("a story the factory writes in spec carries its worktree, so the context watch owns the step and resume reads its state", async () => {
  const ctx = setup("", "on", "spec");
  const { paseo, started } = fakePaseo();
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  const story = field(ctx.stateFile, "story")!;
  assert.equal(field(story, "worktree"), ctx.worktree);
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    async () => null,
    undefined,
    undefined,
    undefined,
    async () => ctx.root,
    undefined,
    loopRegistry(),
  );
  assert.equal(started.length, 1);
  assert.equal(field(ctx.stateFile, "agent"), "n1");
  assert.equal(await initiative.stepActive(sliceLabels("plan"), "n1"), true);
});

test("a slice naming an existing todo story with no worktree line gets the slice's, so the context watch owns its Plan agent", async () => {
  const ctx = setup("", "on", "spec");
  const story = withStory(ctx, "", "todo");
  const { paseo, started } = fakePaseo();
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(field(story, "worktree"), ctx.worktree);
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    async () => null,
    undefined,
    undefined,
    undefined,
    async () => ctx.root,
    undefined,
    loopRegistry(),
  );
  assert.equal(started.length, 1);
  assert.equal(field(ctx.stateFile, "agent"), "n1");
  assert.equal(await initiative.stepActive(sliceLabels("plan"), "n1"), true);
});

// A blocked slice tells the manager once and leaves the runnable set, so the next slice can run.
const blockedCases: [string, () => { ctx: ReturnType<typeof setup>; known: Record<string, { status: string }>; ports?: (paseo: TickPaseo) => void }][] = [
  [
    "an Implement cycle that finished without being ticked",
    () => {
      const ctx = setup("agent: i-1");
      withStory(ctx, "step: implement\nround: 1\ncycle: 1\nagent: i-1\nstatus: implementing", "implement-done", cycles(false));
      return { ctx, known: { "i-1": { status: "idle" } } };
    },
  ],
  [
    "implement-blocked",
    () => {
      const ctx = setup("agent: i-1");
      withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-blocked", cycles(false));
      return { ctx, known: { "i-1": { status: "idle" } } };
    },
  ],
  [
    "diagnose-blocked",
    () => {
      const ctx = setup("agent: i-1");
      withStory(ctx, "step: diagnose\nround: 1\nagent: i-1\nstatus: planning", "diagnose-blocked", cycles(false));
      return { ctx, known: { "i-1": { status: "idle" } } };
    },
  ],
  [
    "a review still blocking at the round limit",
    () => ({ ctx: reviewSlice("review-done", { reviewRound: 3, findings: OPEN }).ctx, known: { "r-1": { status: "idle" } } }),
  ],
  [
    "a PR closed without merging",
    () => {
      const { ctx } = shipSlice({ pr: "7" });
      return { ctx, known: {}, ports: (paseo) => void shipPorts(paseo, prAt("closed")) };
    },
  ],
];
for (const [name, build] of blockedCases) {
  test(`${name} steers the manager once and sets ready: blocked`, async () => {
    const { ctx, known, ports } = build();
    const { paseo, created } = fakePaseo(known);
    ports?.(paseo);
    const steers: string[] = [];
    paseo.steer = async (line) => void steers.push(line);
    for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
    // A slice already at review round 3 also gets its one pending round 3 nudge; that isn't the block steer.
    const blocked = steers.filter((line) => !/reached review round 3/.test(line));
    assert.equal(blocked.length, 1);
    assert.match(blocked[0], /s1/);
    assert.equal(field(ctx.stateFile, "ready"), "blocked");
    assert.equal(created.length, 0);
    assert.equal(runnableSlices(readFactory(ctx.root)).length, 0);
  });
}

test("test-failed rounds don't use up the review-round budget", async () => {
  // Round 3 of the story is two QA failures and one review; the first review's findings still go back to build.
  const { ctx, story } = reviewSlice("review-done", { round: 3, findings: OPEN });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.deepEqual(created[0].labels, sliceLabels("implement", "4"));
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(field(story, "review_round"), "2");
});

test("review round 3 nudge: a review that fails at review round 2 steers once, before the implement launch", async () => {
  const log: string[] = [];
  const steers: string[] = [];
  const failReview = async (reviewRound: number, round: number) => {
    const { ctx, story } = reviewSlice("review-done", { reviewRound, round, findings: OPEN });
    const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
    const create = paseo.agents.create.bind(paseo.agents);
    paseo.agents.create = async (spec) => { log.push("launch"); return create(spec); };
    paseo.steer = async (line: string) => { steers.push(line); log.push("steer"); return true; };
    await runFactoryTick(ctx.root, paseo);
    return { ctx, story, created };
  };
  await failReview(1, 1);
  assert.equal(steers.length, 0);
  assert.deepEqual(log, ["launch"], "round 1's fail launches round 2 and says nothing");
  log.length = 0;
  const second = await failReview(2, 2);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /has reached review round 3/);
  assert.doesNotMatch(steers[0], /\$/);
  assert.deepEqual(log, ["steer", "launch"]);
  assert.equal(field(second.story, "review_round"), "3");
  assert.equal(field(second.story, "round_nudged"), "3");
  // QA failures raise the story's round without raising its review round, so a QA-only round 3 is quiet.
  const qaOnly = await failReview(1, 3);
  assert.equal(steers.length, 1);
  assert.equal(field(qaOnly.story, "round_nudged"), undefined);
  // Later ticks on a nudged story stay quiet.
  const { paseo: later } = fakePaseo({ "r-1": { status: "idle" } });
  later.steer = async (line: string) => { steers.push(line); return true; };
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(second.ctx.root, later);
  assert.equal(steers.length, 1);
});

// The slice's round 3 steer when its review fails at review round 2, with `cost` as the telemetry port and `story` as extra frontmatter.
async function nudgeWith(cost: TickPaseo["cost"], story: Record<string, string> = {}) {
  const { ctx } = reviewSlice("review-done", { reviewRound: 2, round: 2, findings: OPEN });
  if (Object.keys(story).length) writeFrontmatter(join(ctx.root, "story.md"), story);
  const { paseo } = fakePaseo({ "r-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line: string) => { steers.push(line); return true; };
  paseo.cost = cost;
  await runFactoryTick(ctx.root, paseo);
  return steers;
}
const costRow = (agentId: string, costUsd: number, story = "s1") => ({ at: "2026-01-01T00:00:00Z", agentId, provider: "claude", step: "implement", used: null, max: null, event: "turn" as const, initiative: "m1", story, costUsd });

test("review round 3 nudge: the slice's steer shows its spend against the cap, counting each agent's last cost", async () => {
  const rows = [costRow("a-1", 1), costRow("a-1", 1.2), costRow("a-2", 3), costRow("other", 9, "s2")];
  const [line] = await nudgeWith({ cap: () => 5, rows: () => rows });
  assert.match(line, /has reached review round 3, \$4\.20 of \$5 spent;/);
});

test("review round 3 nudge: the slice's own cost_cap_usd replaces the base cap", async () => {
  const [line] = await nudgeWith({ cap: () => 5, rows: () => [costRow("a-1", 4.2)] }, { cost_cap_usd: "10" });
  assert.match(line, /\$4\.20 of \$10 spent/);
});

test("review round 3 nudge: no matching cost rows leave the steer without spend", async () => {
  const [line] = await nudgeWith({ cap: () => 5, rows: () => [costRow("a-1", 4.2, "s2")] });
  assert.match(line, /has reached review round 3/);
  assert.doesNotMatch(line, /\$/);
});

test("review round 3 nudge: cost rows that fail to load still send the steer, without spend", async () => {
  const steers = await nudgeWith({ cap: () => 5, rows: () => Promise.reject(new Error("x")) });
  assert.equal(steers.length, 1);
  assert.match(steers[0], /has reached review round 3/);
  assert.doesNotMatch(steers[0], /\$/);
});

// Seat profiles on this repo's slices: the seat file's Claude profile, else its role's Claude tier, else MANAGER_MODELS.
const deep: AgentProfile = { id: "p_deep", name: "Deep", provider: "claude", model: "claude-opus-5-5" };
const fast: AgentProfile = { id: "p_fast", name: "Fast", provider: "claude", model: "claude-sonnet-5-5" };
const grok: AgentProfile = { id: "p_grok", name: "Grok", provider: "grok", model: "grok-code" };
const runner: AgentProfile = { id: "p_runner", name: "Runner", provider: "claude", model: "claude-haiku-4-5" };

const withProfiles = (paseo: TickPaseo, list: AgentProfile[]): TickPaseo => ({
  ...paseo,
  profiles: async () => ({ list, runnerProfileId: runner.id }),
});

const seatFile = (root: string, role: string, profile = "") =>
  put(join(root, ".harness", "factory", "seats", `${role}.md`), `---\n${profile ? `profile: ${profile}\n` : ""}---\nNotes.\n`);

test("a seat file's named Claude profile wins; another provider's is skipped for the role's Claude tier", async () => {
  for (const [named, expected] of [[deep.id, "claude/claude-opus-5-5"], [grok.id, "claude/claude-sonnet-5-5"]]) {
    const { root } = setup("agent: dead-1", "on", "test");
    seatFile(root, "qa", named);
    const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
    await runFactoryTick(root, withProfiles(paseo, [deep, fast, grok, runner]));
    assert.deepEqual(created.map((item) => item.config), [{ provider: expected }]);
  }
});

test("a reviewer with no profile is created on the deep profile, and a QA seat on the fast one", async () => {
  const review = setup("agent: dead-1", "on", "review");
  const reviewing = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(review.root, withProfiles(reviewing.paseo, [fast, deep, runner]));
  assert.deepEqual(reviewing.created.map((item) => item.config), [{ provider: "claude/claude-opus-5-5" }]);

  const qaSlice = setup("agent: dead-1", "on", "test");
  seatFile(qaSlice.root, "qa");
  const testing = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(qaSlice.root, withProfiles(testing.paseo, [deep, fast, runner]));
  assert.deepEqual(testing.created.map((item) => item.config), [{ provider: "claude/claude-sonnet-5-5" }]);
});

test("with no matching profile, or no profiles port, a seat is created on MANAGER_MODELS[0]", async () => {
  const none = setup("agent: dead-1", "on", "test");
  const noMatch = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(none.root, withProfiles(noMatch.paseo, [runner]));
  assert.deepEqual(noMatch.created.map((item) => item.config), [MANAGER_MODELS[0]]);

  const bare = setup("agent: dead-1", "on", "test");
  const noPort = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(bare.root, noPort.paseo);
  assert.deepEqual(noPort.created.map((item) => item.config), [MANAGER_MODELS[0]]);

  const broken = setup("agent: dead-1", "on", "test");
  const failing = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(broken.root, { ...failing.paseo, profiles: async () => { throw new Error("config unreachable"); } });
  assert.deepEqual(failing.created.map((item) => item.config), [MANAGER_MODELS[0]]);
});

test("a failed create on the seat's profile falls back to MANAGER_MODELS, and the slice records that agent", async () => {
  const { root, stateFile } = setup("agent: dead-1", "on", "test");
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
  const create = paseo.agents.create;
  const attempted: unknown[] = [];
  paseo.agents.create = async (request) => {
    attempted.push(request.config);
    if (request.config.provider === "claude/claude-sonnet-5-5") throw new Error("model unavailable");
    return create(request);
  };
  const result = await runFactoryTick(root, withProfiles(paseo, [deep, fast, runner]));
  assert.deepEqual(result, { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.deepEqual(attempted, [{ provider: "claude/claude-sonnet-5-5" }, MANAGER_MODELS[0]]);
  assert.deepEqual(created.map((item) => item.config), [MANAGER_MODELS[0]]);
  assert.match(readFileSync(stateFile, "utf8"), /agent: new-1/);
});

test("review round 3 nudge: a steer that returns false or throws stays pending and the next tick steers again", async () => {
  for (const failing of [async () => false, async () => Promise.reject(new Error("no manager"))]) {
    const { ctx, story } = reviewSlice("review-done", { reviewRound: 2, round: 2, findings: OPEN });
    const attempts: string[] = [];
    const { paseo } = fakePaseo({ "r-1": { status: "idle" } });
    paseo.steer = async (line: string) => {
      attempts.push(line);
      return failing();
    };
    await runFactoryTick(ctx.root, paseo);
    assert.equal(attempts.length, 1);
    assert.equal(field(story, "round_nudged"), undefined);
    // Round 3's build is under way; the tick retries the nudge and it is still not delivered.
    await runFactoryTick(ctx.root, paseo);
    assert.equal(attempts.length, 2);
    assert.equal(field(story, "round_nudged"), undefined);
    // The manager is back: the next tick delivers it, records it, and later ticks stay quiet.
    paseo.steer = async (line: string) => { attempts.push(line); return true; };
    await runFactoryTick(ctx.root, paseo);
    assert.equal(attempts.length, 3);
    assert.equal(field(story, "round_nudged"), "3");
    await runFactoryTick(ctx.root, paseo);
    assert.equal(attempts.length, 3);
  }
});

// A build slice whose planner finished (plan-done, idle), with `cost` as the telemetry port and `planner` its session.
async function cappedBuild(cost: TickPaseo["cost"], planner: { status: string; lastUsage?: { totalCostUsd?: number } } = { status: "idle" }) {
  const ctx = setup("agent: p-1");
  const story = withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done", cycles(false));
  const fake = fakePaseo({ "p-1": planner });
  const steers: string[] = [];
  fake.paseo.steer = async (line) => void steers.push(line);
  fake.paseo.cost = cost;
  const result = await runFactoryTick(ctx.root, fake.paseo);
  const again = () => runFactoryTick(ctx.root, fake.paseo);
  return { ctx, story, steers, result, created: fake.created, again };
}

test("cost cap: a build slice at its cap with its turn ended steers once, blocks with block_kind cost-cap and launches nothing", async () => {
  const { ctx, story, steers, result, created } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 5)] });
  assert.equal(result.kind, "waiting");
  assert.equal(steers.length, 1);
  assert.match(steers[0], /cost cap \(\$5\.00 of \$5\)/);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(story, "block_kind"), "cost-cap");
  assert.equal(created.length, 0);
});

test("cost cap: a build slice just under its cap launches Implement as before", async () => {
  const { ctx, steers, created } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 4.99)] });
  assert.equal(created.length, 1);
  assert.equal(steers.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), undefined);
});

test("cost cap: a running planner is not blocked even over the cap", async () => {
  const { ctx, steers, result } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 9)] }, { status: "running" });
  assert.equal(steers.length, 0);
  assert.equal(result.kind, "alive");
  assert.equal(field(ctx.stateFile, "ready"), undefined);
});

test("cost cap: with no cost port the slice is not capped", async () => {
  const { ctx, steers, created } = await cappedBuild(undefined);
  assert.equal(created.length, 1);
  assert.equal(steers.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), undefined);
});

test("cost cap: the slice agent's live cost counts with rows, even when that agent has no row yet", async () => {
  // $3 on another agent's row plus $2.50 live on the planner reaches the $5 cap.
  const { ctx, story, steers, created } = await cappedBuild(
    { cap: () => 5, rows: () => [costRow("a-0", 3)] },
    { status: "idle", lastUsage: { totalCostUsd: 2.5 } },
  );
  assert.equal(steers.length, 1);
  assert.match(steers[0], /cost cap \(\$5\.50 of \$5\)/);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(story, "block_kind"), "cost-cap");
  assert.equal(created.length, 0);
});

test("cost cap: a cost reader that throws skips the check and the step launches", async () => {
  const { ctx, steers, created } = await cappedBuild(
    { cap: () => 5, rows: () => Promise.reject(new Error("x")) },
    { status: "idle", lastUsage: { totalCostUsd: 9 } },
  );
  assert.equal(created.length, 1);
  assert.equal(steers.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), undefined);
});

test("cost cap: a slice left at ready blocked stays idle over two passes, with no steer and nothing launched", async () => {
  const { ctx, steers, created, again } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 5)] });
  // The first pass blocked it with one steer; two more passes must neither steer nor launch.
  const second = await again();
  const third = await again();
  assert.equal(second.kind, "idle");
  assert.equal(third.kind, "idle");
  assert.equal(steers.length, 1);
  assert.equal(created.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
});

test("cost cap: clearing ready raises the cap by the base cap, removes block_kind and launches the step", async () => {
  const { ctx, story, steers, created, again } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 5)] });
  writeFrontmatter(ctx.stateFile, { ready: null });
  await again();
  assert.equal(field(story, "cost_cap_usd"), "10");
  assert.equal(field(story, "block_kind"), undefined);
  assert.equal(created.length, 1);
  assert.equal(steers.length, 1);
});

test("cost cap: a cap the manager raised by hand is kept when ready is cleared, and the step launches", async () => {
  const { ctx, story, created, again } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 5)] });
  writeFrontmatter(ctx.stateFile, { ready: null });
  writeFrontmatter(story, { cost_cap_usd: 20 });
  await again();
  assert.equal(field(story, "cost_cap_usd"), "20");
  assert.equal(field(story, "block_kind"), undefined);
  assert.equal(created.length, 1);
});

test("cost cap: the QA seat carries the slice's spend labels, so its spend counts toward the cap", async () => {
  const { ctx } = testSlice("implement-done", "");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
  assert.equal(created[0].labels["loop-initiative"], "m1");
  assert.equal(created[0].labels["loop-story"], "s1");
});

test("the restarted QA seat of an initiative story carries its phase, and a loose story's carries none", async () => {
  // Arrange: the same slice twice, once with its story in phases/2-x of an initiative and once loose.
  const inInitiative = testSlice("implement-done", "");
  const story = join(inInitiative.ctx.root, ".harness", "initiatives", "init-a", "phases", "2-x", "stories", "01-y.md");
  // The spend key only names a phase for a story that has an id.
  put(story, readFileSync(inInitiative.story, "utf8").replace("---\n", "---\nid: S7\n"));
  writeFileSync(inInitiative.ctx.stateFile, readFileSync(inInitiative.ctx.stateFile, "utf8").replace(inInitiative.story, story));
  const loose = testSlice("implement-done", "");
  // Act
  const a = fakePaseo({ "i-1": { status: "idle" } });
  await runFactoryTick(inInitiative.ctx.root, a.paseo);
  const b = fakePaseo({ "i-1": { status: "idle" } });
  await runFactoryTick(loose.ctx.root, b.paseo);
  // Assert: the restart path labels the seat like the launcher does.
  assert.equal(a.created[0].labels.seat, "qa");
  assert.equal(a.created[0].labels["loop-phase"], "2-x");
  assert.equal(b.created[0].labels.seat, "qa");
  assert.equal(b.created[0].labels["loop-phase"], undefined);
});

test("cost cap: a ship slice over its cap is not blocked", async () => {
  const { ctx, story } = shipSlice();
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  paseo.cost = { cap: () => 5, rows: () => [costRow("p-1", 9)] };
  const ship = shipPorts(paseo, prAt("pending"));
  await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.opened.length, 1);
  assert.equal(steers.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), undefined);
  assert.equal(field(story, "block_kind"), undefined);
});

test("cost cap: a review slice at its cap with its turn ended steers once, blocks and launches nothing", async () => {
  const { ctx, story } = reviewSlice("review-done", { findings: OPEN });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  paseo.cost = { cap: () => 5, rows: () => [costRow("r-1", 5)] };
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.equal(steers.length, 1);
  assert.match(steers[0], /cost cap \(\$5\.00 of \$5\)/);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(story, "block_kind"), "cost-cap");
  assert.equal(created.length, 0);
});

test("cost cap: a test slice entering QA at its cap blocks and launches no seat", async () => {
  const { ctx, story } = testSlice("implement-done", "");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  paseo.cost = { cap: () => 5, rows: () => [costRow("i-1", 5)] };
  await runFactoryTick(ctx.root, paseo); // build hands over to test
  await runFactoryTick(ctx.root, paseo);
  assert.equal(steers.length, 1);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(story, "block_kind"), "cost-cap");
  assert.equal(created.length, 0);
});

test("cost cap: after ready is cleared, a cost reader that throws keeps the slice waiting and the raise happens once it reads", async () => {
  const rows = [costRow("p-1", 5)];
  let broken = false;
  const { ctx, story, steers, created, again } = await cappedBuild({ cap: () => 5, rows: () => (broken ? Promise.reject(new Error("x")) : rows) });
  writeFrontmatter(ctx.stateFile, { ready: null });
  broken = true;
  const waiting = await again();
  assert.equal(waiting.kind, "waiting");
  assert.equal(created.length, 0);
  assert.equal(field(story, "block_kind"), "cost-cap");
  broken = false;
  await again();
  assert.equal(field(story, "cost_cap_usd"), "10");
  assert.equal(created.length, 1);
  assert.equal(steers.length, 1);
});

const bash = (id: string, command: string): SeatPrompt => ({ id, name: "Bash", kind: "tool", detail: { type: "shell", command } });

// A live builder seat `b-1` waiting on `prompts`, with a port that records answers (and removes the answered prompt).
function promptSlice(prompts: SeatPrompt[], state = "") {
  const ctx = setup(`agent: b-1\nseat: builder${state ? `\n${state}` : ""}`, "on", "review");
  const known: Known = { "b-1": { status: "running", pendingPermissions: prompts } };
  const { paseo, created } = fakePaseo(known);
  const answers: PromptAnswer[] = [];
  const steers: string[] = [];
  let clock = Date.parse("2026-11-14T10:00:00Z");
  const ref = paseo.agents.ref;
  paseo.agents.ref = (id) => ({
    ...ref(id),
    respondToPermission: async (answer: PromptAnswer) => {
      answers.push(answer);
      known[id].pendingPermissions = known[id].pendingPermissions?.filter((item) => item.id !== answer.requestId);
    },
  });
  paseo.steer = async (line) => { steers.push(line); return true; };
  paseo.now = () => clock;
  return { ...ctx, paseo, created, known, answers, steers, advance: (minutes: number) => (clock += minutes * 60_000) };
}

test("a live seat's prompt inside its worktree is approved once by the tick, with no steer", async () => {
  const { root, stateFile, paseo, answers, steers, created } = promptSlice([bash("p1", 'find . -name "*.ts"'), { id: "p2", name: "Read", kind: "tool", detail: { type: "read", filePath: "server/a.ts" } }]);
  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "alive", slice: "s1", agent: "b-1" });
  assert.deepEqual(answers.map((answer) => answer.requestId), ["p1", "p2"]);
  assert.deepEqual(answers[0].response, { behavior: "allow" });
  assert.deepEqual(steers, []);
  assert.equal(field(stateFile, "prompt"), undefined);
  assert.equal(created.length, 0);
});

test("a prompt in a slice's extra paths, or the manager's, is approved too", async () => {
  const slice = promptSlice([bash("p1", "ls /e2e/build/dist")], "paths: /e2e/build");
  await runFactoryTick(slice.root, slice.paseo);
  assert.deepEqual(slice.answers.map((answer) => answer.requestId), ["p1"]);

  const factory = promptSlice([bash("p1", "ls ~/qp-e2e")]);
  put(join(factory.root, ".harness", "factory", "manager.md"), "---\npaths: ~/qp-e2e\n---\n");
  await runFactoryTick(factory.root, factory.paseo);
  assert.deepEqual(factory.answers.map((answer) => answer.requestId), ["p1"]);
});

test("a destructive or out-of-scope prompt is left for a human: the manager hears once, and the digest lists it", async () => {
  const { root, stateFile, paseo, answers, steers } = promptSlice([bash("p1", "git push --force origin HEAD")]);
  await runFactoryTick(root, paseo);
  assert.deepEqual(answers, []);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /Slice s1's builder seat waits on a permission prompt the tick won't answer: Bash: git push --force origin HEAD \(pushes to the remote\)\. Answer it in session b-1\./);
  assert.equal(field(stateFile, "prompt"), "p1");
  assert.equal(field(stateFile, "prompt_since"), "2026-11-14T10:00:00.000Z");
  assert.equal(field(stateFile, "prompt_steered"), "asked");
  assert.match(readFileSync(join(root, ".harness", "factory", "digest.md"), "utf8"), /## Needs you\n- m1\/s1: phase review, waits on a permission prompt since 2026-11-14T10:00:00.000Z: Bash: git push --force/);
  // The next pass, still within the limit, says nothing more.
  await runFactoryTick(root, paseo);
  assert.equal(steers.length, 1);
});

test("a prompt waiting past prompt_minutes is reported stalled once, and the fields clear once it is answered", async () => {
  const { root, stateFile, paseo, steers, known, advance } = promptSlice([bash("p1", "docker compose up -d")]);
  put(join(root, ".harness", "factory", "manager.md"), "---\nprompt_minutes: 5\n---\n");
  await runFactoryTick(root, paseo);
  advance(4);
  await runFactoryTick(root, paseo);
  assert.equal(steers.length, 1);
  advance(2);
  await runFactoryTick(root, paseo);
  assert.equal(steers.length, 2);
  assert.match(steers[1], /Slice s1's builder seat has waited 6 minutes on a permission prompt: Bash: docker compose up -d \(starts, stops or removes containers\)/);
  assert.equal(field(stateFile, "prompt_steered"), "stalled");
  assert.match(readFileSync(join(root, ".harness", "factory", "digest.md"), "utf8"), /stalled on a permission prompt since/);
  advance(30);
  await runFactoryTick(root, paseo);
  assert.equal(steers.length, 2);
  // A human answered it: the next pass clears the record.
  known["b-1"].pendingPermissions = [];
  await runFactoryTick(root, paseo);
  for (const name of ["prompt", "prompt_what", "prompt_since", "prompt_steered"]) assert.equal(field(stateFile, name), undefined);
  assert.doesNotMatch(readFileSync(join(root, ".harness", "factory", "digest.md"), "utf8"), /permission prompt/);
});

test("an undelivered prompt steer is tried again next pass, and a handle that can't answer escalates a safe prompt", async () => {
  const { root, stateFile, paseo, steers } = promptSlice([bash("p1", "npm test")]);
  const ref = paseo.agents.ref;
  paseo.agents.ref = (id) => ({ refresh: ref(id).refresh });
  paseo.steer = async (line) => { steers.push(line); return false; };
  await runFactoryTick(root, paseo);
  assert.match(steers[0], /npm test \(this handle can't answer prompts\)/);
  assert.equal(field(stateFile, "prompt"), "p1");
  assert.equal(field(stateFile, "prompt_steered"), undefined);
  paseo.steer = async (line) => { steers.push(line); return true; };
  await runFactoryTick(root, paseo);
  assert.equal(steers.length, 2);
  assert.equal(field(stateFile, "prompt_steered"), "asked");
});

test("a seat restarted after waiting on a prompt drops the old prompt record", async () => {
  const { root, stateFile } = setup("agent: dead-1\nseat: qa\nprompt: p9\nprompt_what: x\nprompt_since: 2026-11-14T10:00:00.000Z\nprompt_steered: asked", "on", "test");
  const { paseo } = fakePaseo({ "dead-1": { status: "error" } });
  assert.equal((await runFactoryTick(root, paseo)).kind, "restarted");
  for (const name of ["prompt", "prompt_what", "prompt_since", "prompt_steered"]) assert.equal(field(stateFile, name), undefined);
});

test("seatPrompt trims oversized mission, project and design sections with file references", () => {
  const { root } = setup("", "on", "ship");
  const slice = { ...readFactory(root).missions[0].slices[0], design: "d".repeat(5_000) };
  const prompt = seatPrompt("builder", slice, "m".repeat(2_000), "p".repeat(1_500), "/f/missions/m1/slices/s1");
  assert.match(prompt, /truncated; see `\/f\/missions\/m1\/mission\.md`/);
  assert.match(prompt, /truncated; see `\/f\/project\.md`/);
  assert.match(prompt, /truncated; see `\/f\/missions\/m1\/slices\/s1\/design\.md`/);
  assert.ok(!prompt.includes("m".repeat(1_300)));
  assert.ok(!prompt.includes("p".repeat(900)));
  assert.ok(!prompt.includes("d".repeat(4_100)));
});

test("the builder seat's prompt carries the undo guard; other seats' don't", async () => {
  const { root } = setup("", "on", "ship");
  const slice = readFactory(root).missions[0].slices[0];
  assert.ok(seatPrompt("builder", slice, "o", "p", "/h").includes(UNDO_GUARD));
  assert.ok(!seatPrompt("qa", slice, "o", "p", "/h").includes(UNDO_GUARD));
  assert.match(UNDO_GUARD, /never run a whole-file `git checkout`, `git restore` or `git stash` on a file with uncommitted work/i);
});

test("the reviewer seat's prompt names review-done and review-failed markers", () => {
  const { root } = setup("", "on", "ship");
  const slice = readFactory(root).missions[0].slices[0];
  const prompt = seatPrompt("reviewer", slice, "o", "p", "/h");
  assert.match(prompt, /set `## Status`.*`review-done`/);
  assert.match(prompt, /`review-failed`/);
  assert.match(prompt, /Do not write `approved`/);
  assert.ok(!seatPrompt("qa", slice, "o", "p", "/h").includes("review-done"));
});

test("another repo's seat on a Cursor profile never falls back to a Claude model", async () => {
  const composer: AgentProfile = { id: "p_comp", name: "Composer", provider: "cursor", model: "composer-2.5" };
  const { root, worktree } = setup("agent: dead-1", "on", "test");
  writeFileSync(join(worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(root, "qa", composer.id);
  const { paseo } = fakePaseo({ "dead-1": { status: "error" } });
  const attempted: string[] = [];
  paseo.agents.create = async (request) => { attempted.push(request.config.provider); return Promise.reject(new Error("down")); };
  await runFactoryTick(root, withProfiles(paseo, [composer, deep, fast, runner]));
  assert.ok(attempted.length > 0 && attempted.every((provider) => provider.startsWith("cursor/")));
});

test("this repo's seat stays on Claude even under a Cursor runner", async () => {
  const { root } = setup("agent: dead-1", "on", "test");
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
  const list: AgentProfile[] = [{ id: "p_cr", name: "Runner", provider: "cursor", model: "composer-2.5" }, fast];
  await runFactoryTick(root, { ...paseo, profiles: async () => ({ list, runnerProfileId: "p_cr" }) });
  assert.deepEqual(created.map((item) => item.config), [{ provider: "claude/claude-sonnet-5-5" }]);
});

test("a slice in another repo's worktree falls back to Cursor when unset, and respects explicit non-Cursor seat profiles", async () => {
  const composer: AgentProfile = { id: "p_comp", name: "Business - Coder", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const agy: AgentProfile = { id: "p_agy", name: "Antigravity Neon", provider: "antigravity", model: "gemini-4-neon" };
  const profiles = [composer, grokDeep, agy, deep, fast, runner];

  // Unset seat profile falls back to Cursor Composer even with a Claude runner.
  const unset = setup("agent: dead-1", "on", "test");
  writeFileSync(join(unset.worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(unset.root, "qa");
  const unsetPaseo = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(unset.root, withProfiles(unsetPaseo.paseo, profiles));
  assert.deepEqual(unsetPaseo.created.map((item) => (item.config as { provider: string }).provider), ["cursor/composer-2.5"]);

  // Explicit Antigravity seat profile wins and does not fall back to Cursor.
  const explicitAgy = setup("agent: dead-1", "on", "test");
  writeFileSync(join(explicitAgy.worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(explicitAgy.root, "qa", agy.id);
  const agyPaseo = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(explicitAgy.root, withProfiles(agyPaseo.paseo, profiles));
  assert.deepEqual(agyPaseo.created.map((item) => (item.config as { provider: string }).provider), ["antigravity/gemini-4-neon"]);

  // Explicit Claude seat profile wins too.
  const explicitClaude = setup("agent: dead-1", "on", "test");
  writeFileSync(join(explicitClaude.worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(explicitClaude.root, "qa", fast.id);
  const claudePaseo = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(explicitClaude.root, withProfiles(claudePaseo.paseo, profiles));
  assert.deepEqual(claudePaseo.created.map((item) => (item.config as { provider: string }).provider), ["claude/claude-sonnet-5-5"]);
});

test("a slice in another repo's worktree puts the reviewer on the Cursor deep tier when unset", async () => {
  const composer: AgentProfile = { id: "p_comp", name: "Business - Coder", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const grokFast: AgentProfile = { id: "p_fast", name: "Grok fast", provider: "cursor", model: "grok-code-fast" };
  const { root, worktree, stateFile } = setup("agent: dead-1\nseat: reviewer", "on", "review");
  writeFileSync(join(worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(root, withProfiles(paseo, [composer, grokFast, grokDeep, deep, fast, runner]));
  assert.equal(field(stateFile, "seat"), "reviewer");
  assert.deepEqual(created.map((item) => (item.config as { provider: string }).provider), ["cursor/grok-4.7"]);
});

test("a product repo reviewer seat respects an explicit Antigravity or Cursor seat profile", async () => {
  const composer: AgentProfile = { id: "p_comp", name: "Business - Coder", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const agy: AgentProfile = { id: "p_agy", name: "Antigravity Neon", provider: "antigravity", model: "gemini-4-neon" };

  const agyRev = setup("agent: dead-1\nseat: reviewer", "on", "review");
  writeFileSync(join(agyRev.worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(agyRev.root, "reviewer", agy.id);
  const agyPaseo = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(agyRev.root, withProfiles(agyPaseo.paseo, [composer, grokDeep, agy, deep, fast, runner]));
  assert.deepEqual(agyPaseo.created.map((item) => (item.config as { provider: string }).provider), ["antigravity/gemini-4-neon"]);

  const compRev = setup("agent: dead-1\nseat: reviewer", "on", "review");
  writeFileSync(join(compRev.worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(compRev.root, "reviewer", composer.id);
  const compPaseo = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(compRev.root, withProfiles(compPaseo.paseo, [composer, grokDeep, agy, deep, fast, runner]));
  assert.deepEqual(compPaseo.created.map((item) => (item.config as { provider: string }).provider), ["cursor/composer-2.5"]);
});
