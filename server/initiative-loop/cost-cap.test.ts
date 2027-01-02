import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_LOOP_CONFIG } from "../../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../../shared/agent-runner";
import type { TelemetryRow } from "../context-telemetry";
import { writeFrontmatter } from "../harness-layout";
import { createInitiativeLoop, fixture, fakePaseo, noExtras, storyMeta, capped, capBlocked, loopLines } from "../../test-support/initiative-loop-fixtures";

test("at 1x of the cap the story continues and logs once; no block, no card", async () => {
  // Arrange: $5.12 spent against a $5 cap.
  const hit: string[] = [];
  const fx = capped(4.12, 5, "completed", "implement-done", (id) => hit.push(id));
  // Act
  await fx.end();
  // Assert: it moved on to review, recorded the pass once, and raised no cap card.
  const meta = storyMeta(fx.story);
  assert.notEqual(meta.status, "blocked");
  assert.equal(meta.cap_passed, "5.12");
  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["review"]);
  assert.deepEqual(hit, []);
  assert.equal(loopLines(fx.story).filter((line) => /passed its cost cap/.test(line)).length, 1);

  // A second turn end past the cap doesn't log it again.
  writeFrontmatter(fx.story, { status: "implementing", step: "implement", agent: "a1" });
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  await fx.end();
  assert.equal(loopLines(fx.story).filter((line) => /passed its cost cap/.test(line)).length, 1);
});

test("at 3x of the cap it blocks as cost-cap with cause and alert cost-ceiling, calls onCostCap, and starts no next step", async () => {
  const hit: string[] = [];
  const fx = capped(14, 5, "completed", "implement-done", (id) => hit.push(id));
  await fx.end();
  const meta = storyMeta(fx.story);
  assert.equal(meta.status, "blocked");
  assert.equal(meta.block_kind, "cost-cap");
  assert.equal(meta.block_cause, "cost-ceiling");
  assert.equal(meta.alert, "cost-ceiling");
  assert.equal(meta.blocked_reason, "cost cap ($15.00 of $5)");
  assert.deepEqual(fx.created, []);
  assert.deepEqual(hit, ["a1"]);

  const under = capped(13.9, 5, "completed", "plan-done", (id) => hit.push(id));
  await under.end();
  assert.notEqual(storyMeta(under.story).status, "blocked");
  assert.deepEqual(hit, ["a1"]);
});

// The round 3 nudge: a review that fails at `round` ends the turn of agent a1; `onRoundNudge` sees `created` as it was then.
function nudging(send: (agentId: string, line: string, createdSoFar: number) => boolean | Promise<boolean>, spent?: number) {
  const fx = fixture("a1");
  const nudges: { agentId: string; line: string; spend?: string; createdSoFar: number }[] = [];
  let created: ReturnType<typeof fakePaseo>["created"] = [];
  const rows = (spent === undefined
    ? []
    : [{ at: "2026-10-01T10:00:00.000Z", agentId: "p0", step: "plan", event: "turn", initiative: "demo", story: "S1", costUsd: spent }]) as unknown as TelemetryRow[];
  const make = () =>
    createInitiativeLoop(
      async () => DEFAULT_LOOP_CONFIG,
      async () => FALLBACK_AGENT_CONFIG,
      noExtras,
      async () => null,
      spent === undefined ? undefined : { cap: async () => 5, rows: async () => rows },
      undefined,
      undefined,
      undefined,
      (agentId, line, spend) => {
        nudges.push({ agentId, line, spend, createdSoFar: created.length });
        return send(agentId, line, created.length);
      },
    );
  const failed = async (initiative: ReturnType<typeof make>, round: number) => {
    writeFrontmatter(fx.story, { status: "reviewing", step: "review", round, agent: "a1" });
    writeFileSync(
      join(fx.worktree, ".harness", "state.md"),
      "# S1 — Demo story\n\n## Status\nreview-failed\n\n## Review findings\n- [ ] blocking: a.ts:1 — wrong — fix\n",
      "utf8",
    );
    const fake = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review", "loop-round": String(round) } }]);
    created = fake.created;
    await initiative.onTurnEnded(fake.api, { agentId: "a1", outcome: { kind: "completed" } } as never);
    return { ...fake, tick: () => initiative.tick() };
  };
  return { ...fx, nudges, make, failed };
}

test("a review that fails at round 1 sends no nudge", async () => {
  const fx = nudging(() => true);
  const run = await fx.failed(fx.make(), 1);
  assert.deepEqual(run.created.map((agent) => agent.labels["loop-round"]), ["2"]);
  assert.deepEqual(fx.nudges, []);
  assert.equal(storyMeta(fx.story).round_nudged, undefined);
});

test("a review that fails at round 2 nudges once with the reviewer's agent id before the round 3 agent starts", async () => {
  const fx = nudging(() => true);
  const loop = fx.make();
  const run = await fx.failed(loop, 2);
  assert.deepEqual(run.created.map((agent) => agent.labels["loop-round"]), ["3"]);
  assert.equal(fx.nudges.length, 1);
  assert.equal(fx.nudges[0].agentId, "a1");
  assert.equal(fx.nudges[0].createdSoFar, 0);
  assert.equal(fx.nudges[0].line, "S1 (Demo story) has reached review round 3; the cap on rounds and spend is near.");
  assert.equal(storyMeta(fx.story).round_nudged, "3");
  // A restart is a new loop instance on the same story: the recorded nudge isn't sent again.
  await fx.failed(fx.make(), 2);
  assert.equal(fx.nudges.length, 1);
});

test("the nudge line shows the story's spend against the cap when readCost knows it", async () => {
  const fx = nudging(() => true, 4.2);
  await fx.failed(fx.make(), 2);
  assert.equal(
    fx.nudges[0].line,
    "S1 (Demo story) has reached review round 3, $4.20 of $5 spent; the cap on rounds and spend is near.",
  );
  // The spend goes to the channel as its own value, so the receiver needn't parse it out of the line.
  assert.equal(fx.nudges[0].spend, "$4.20 of $5");
});

test("a story already nudged is not sent again, and unknown spend passes no spend detail", async () => {
  const fx = nudging(() => true);
  const loop = fx.make();
  await fx.failed(loop, 2);
  assert.equal(fx.nudges[0].spend, undefined);
  await loop.tick();
  assert.equal(fx.nudges.length, 1);
});

test("a nudge nobody received stays pending: no round_nudged, and a later tick sends it once the channel is live", async () => {
  let live = false;
  const fx = nudging(() => live);
  const initiative = fx.make();
  await fx.failed(initiative, 2);
  assert.equal(fx.nudges.length, 1);
  assert.equal(storyMeta(fx.story).round_nudged, undefined);

  // The channel is still down: the tick tries again on the round 3 agent and records nothing.
  await initiative.tick();
  assert.equal(fx.nudges.length, 2);
  assert.equal(fx.nudges[1].agentId, "n1");
  assert.equal(storyMeta(fx.story).round_nudged, undefined);

  // The channel comes up: the next tick delivers it and records it, and a further tick stays quiet.
  live = true;
  await initiative.tick();
  assert.equal(fx.nudges.length, 3);
  assert.equal(storyMeta(fx.story).round_nudged, "3");
  await initiative.tick();
  assert.equal(fx.nudges.length, 3);
});

test("a failed turn at the cap blocks; a canceled one and one under the cap do not", async () => {
  const failed = capped(14, 5, "failed", "implement-running");
  await failed.end();
  assert.equal(storyMeta(failed.story).block_kind, "cost-cap");

  const canceled = capped(14, 5, "canceled");
  await canceled.end();
  assert.equal(storyMeta(canceled.story).status, "implementing");

  const under = capped(3.9, 5);
  await under.end();
  assert.notEqual(storyMeta(under.story).status, "blocked");
  assert.deepEqual(under.created.map((agent) => agent.labels["loop-step"]), ["review"]);
});

test("a story's cost_cap_usd overrides the base cap; no cost data and a pr-open story never block", async () => {
  const raised = capped(14, 5);
  writeFrontmatter(raised.story, { cost_cap_usd: 10 });
  await raised.end();
  assert.notEqual(storyMeta(raised.story).block_kind, "cost-cap");

  const lowered = capped(8, 5);
  writeFrontmatter(lowered.story, { cost_cap_usd: 3 });
  await lowered.end();
  assert.equal(storyMeta(lowered.story).blocked_reason, "cost cap ($9.00 of $3)");

  const open = capped(9, 5);
  writeFrontmatter(open.story, { status: "pr-open" });
  await open.end();
  assert.notEqual(storyMeta(open.story).block_kind, "cost-cap");
});

// Telemetry rows for story S1 in two phases: S1 of phase 2 ("2-b") has spent a lot, S1 of this fixture's phase ("1-meter") little.
function twoPhaseRows(phaseOneCost: number, phaseTwoCost: number) {
  const row = { at: "2026-10-01T10:00:00.000Z", step: "plan", event: "turn", initiative: "demo", story: "S1" };
  return [
    { ...row, agentId: "p1", phase: "1-meter", costUsd: phaseOneCost },
    { ...row, agentId: "p2", phase: "2-b", costUsd: phaseTwoCost },
  ] as unknown as TelemetryRow[];
}

test("the 3x ceiling counts only this story's phase: another phase's S1 over the cap does not block it", async () => {
  // Arrange: a $5 cap; phase 2's S1 spent $20, but this phase 1 S1 only $1.
  const fx = capped(0, 5, "completed", "implement-done");
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => 5, rows: async () => twoPhaseRows(1, 20) },
  );
  // Act
  await initiative.onTurnEnded(fx.api, { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<typeof initiative.onTurnEnded>[1]);
  // Assert: it moved on to review instead of blocking on a cost cap.
  assert.notEqual(storyMeta(fx.story).block_kind, "cost-cap");
  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["review"]);
});

test("raiseCapTo measures spend in this story's phase only, so another phase's S1 spend doesn't refuse the cap", async () => {
  // Arrange: blocked on a $5 cap with $2 spent in this phase and $6 in phase 2.
  const fx = capBlocked("cost-cap", { cap_passed: "5.12" });
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => 5, rows: async () => twoPhaseRows(2, 6) },
  );
  // Act and assert: $3 is above this phase's $2 spend, so it is accepted and the story reopens.
  assert.deepEqual(await initiative.raiseCapTo(fx.ref, 3), { error: null });
  assert.equal(storyMeta(fx.story).status, "implementing");
  // A cap at or below this phase's own spend is still refused.
  const again = capBlocked("cost-cap", { cap_passed: "5.12" });
  assert.notEqual((await initiative.raiseCapTo(again.ref, 2)).error, null);
});

test("a turn ending on a story that is already blocked keeps its block, even over the cap", async () => {
  const fx = capped(14, 5, "failed", "implement-running");
  writeFrontmatter(fx.story, { status: "blocked", blocked_from: "implementing", block_kind: "step", block_cause: "idle", blocked_reason: "Gave up" });
  await fx.end();
  const meta = storyMeta(fx.story);
  assert.equal(meta.block_kind, "step");
  assert.equal(meta.blocked_from, "implementing");
  assert.equal(meta.blocked_reason, "Gave up");
});

test("raiseCap adds the base cap to the story's cap and reopens it without touching the marker", async () => {
  const fx = capBlocked("cost-cap");
  const before = readFileSync(fx.state, "utf8");
  await fx.initiative.raiseCap(fx.ref);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, Number(meta.cost_cap_usd), meta.block_kind, meta.blocked_from], ["implementing", 10, undefined, undefined]);
  assert.equal(readFileSync(fx.state, "utf8"), before);

  const second = capBlocked("cost-cap", { cost_cap_usd: 10 });
  await second.initiative.raiseCap(second.ref);
  assert.equal(Number(storyMeta(second.story).cost_cap_usd), 15);

  const left = capBlocked("cost-cap-left");
  await left.initiative.raiseCap(left.ref);
  assert.deepEqual([storyMeta(left.story).status, Number(storyMeta(left.story).cost_cap_usd)], ["implementing", 10]);
});

test("leaveStopped marks a cost-cap block as left and keeps it blocked", async () => {
  const fx = capBlocked("cost-cap");
  await fx.initiative.leaveStopped(fx.ref);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.block_kind, meta.blocked_from], ["blocked", "cost-cap-left", "implementing"]);
});

test("raiseCap and leaveStopped refuse a story that isn't blocked on a cost cap", async () => {
  const other = capBlocked("ci");
  const before = readFileSync(other.story, "utf8");
  await other.initiative.raiseCap(other.ref);
  await other.initiative.leaveStopped(other.ref);
  await other.initiative.raiseCap({ ...other.ref, storyId: "S9" });
  assert.equal(readFileSync(other.story, "utf8"), before);

  const left = capBlocked("cost-cap-left");
  const leftBefore = readFileSync(left.story, "utf8");
  await left.initiative.leaveStopped(left.ref);
  assert.equal(readFileSync(left.story, "utf8"), leftBefore);
});

test("retryStep on a cost-cap block raises the cap, so the fresh step isn't blocked again", async () => {
  const fx = capBlocked("cost-cap", { step: "implement", round: 1 });
  const { api, created } = fakePaseo([{ id: "a1", labels: fx.labels, status: "closed" }]);
  const result = await fx.initiative.retryStep(api, fx.ref);
  assert.equal(result.ok, true);
  assert.equal(created.length, 1);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, Number(meta.cost_cap_usd), meta.block_kind], ["implementing", 10, undefined]);
});

test("raiseCapTo writes the chosen cap and reopens; it refuses a cap at or below spend and a story not blocked on a cost cap", async () => {
  // Arrange: a story blocked on its cost cap with $6 spent.
  const fx = capBlocked("cost-cap", { cap_passed: "5.12" }, 6);
  const before = readFileSync(fx.story, "utf8");

  // Act and assert: a cap at or below spend is refused and the story is left alone.
  assert.notEqual((await fx.initiative.raiseCapTo(fx.ref, 6)).error, null);
  assert.notEqual((await fx.initiative.raiseCapTo(fx.ref, 4)).error, null);
  assert.equal(readFileSync(fx.story, "utf8"), before);

  // Act and assert: a cap above spend is written as chosen (not base + cap) and the story reopens.
  assert.deepEqual(await fx.initiative.raiseCapTo(fx.ref, 7.5), { error: null });
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, Number(meta.cost_cap_usd), meta.block_kind, meta.cap_passed], ["implementing", 7.5, undefined, undefined]);

  // A story blocked on something else is refused and left alone.
  const other = capBlocked("ci", {}, 1);
  const otherBefore = readFileSync(other.story, "utf8");
  assert.notEqual((await other.initiative.raiseCapTo(other.ref, 50)).error, null);
  assert.equal(readFileSync(other.story, "utf8"), otherBefore);
});

test("retryStep with capUsd gives an ended session the chosen cap rather than base + cap", async () => {
  const fx = capBlocked("cost-cap", { step: "implement", round: 1 });
  const { api, created } = fakePaseo([{ id: "a1", labels: fx.labels, status: "closed" }]);
  const result = await fx.initiative.retryStep(api, fx.ref, { capUsd: 8 });
  assert.equal(result.ok, true);
  assert.equal(created.length, 1);
  assert.equal(Number(storyMeta(fx.story).cost_cap_usd), 8);
});

test("retryStep with a capUsd at or below spend is refused and starts nothing", async () => {
  const fx = capBlocked("cost-cap", { step: "implement", round: 1 }, 6);
  const { api, created } = fakePaseo([{ id: "a1", labels: fx.labels, status: "closed" }]);
  const result = await fx.initiative.retryStep(api, fx.ref, { capUsd: 6 });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /above its spend/);
  assert.equal(created.length, 0);
});
