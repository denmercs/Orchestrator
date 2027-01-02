import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MANAGER_MODELS } from "./factory-manager";
import { runFactoryTick } from "./factory-tick";
import { writeFrontmatter } from "./harness-layout";
import { RESTART_LINE } from "./story-steps";
import { put, shareParentWorktree, fakePaseo, field, sliceLabels, testSlice, writeProof, gitWorktree, reviewSlice, OPEN, shipPorts } from "./factory-tick-fixtures";

test("entering test starts the QA seat on the manager models, with the spec's checks and where to write its verdict", async () => {
  const { ctx } = testSlice("implement-done", "");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
  assert.deepEqual(created[0].config, MANAGER_MODELS[0]);
  assert.match(created[0].prompt, /npm test` passes and the widget renders/);
  assert.match(created[0].prompt, /proof\.md/);
  assert.match(created[0].prompt, /\.harness\/state\.md/);
  assert.match(created[0].prompt, /test-done/);
  assert.match(created[0].prompt, /test-failed/);
  assert.equal(field(ctx.stateFile, "seat"), "qa");
  assert.equal(field(ctx.stateFile, "agent"), "new-1");
});

test("test-done with a filled proof.md and a finished turn moves the slice to review", async () => {
  const { ctx } = testSlice("test-done");
  writeProof(ctx.root, "All checks pass.\n");
  const { paseo, created } = fakePaseo({ "q-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "review" });
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(created.length, 0);
});

test("test-done waits while proof.md is empty or the QA seat is mid-turn", async () => {
  const empty = testSlice("test-done");
  writeProof(empty.ctx.root, "\n");
  const a = fakePaseo({ "q-1": { status: "idle" } });
  assert.equal((await runFactoryTick(empty.ctx.root, a.paseo)).kind, "waiting");
  assert.equal(field(empty.ctx.stateFile, "phase"), "test");

  const running = testSlice("test-done");
  writeProof(running.ctx.root, "All checks pass.\n");
  const b = fakePaseo({ "q-1": { status: "running" } });
  assert.equal((await runFactoryTick(running.ctx.root, b.paseo)).kind, "alive");
  assert.equal(field(running.ctx.stateFile, "phase"), "test");
});

test("an idle QA seat with no verdict is nudged once and kept, and replaced only after the stall timeout", async () => {
  const { ctx } = testSlice("implement-done");
  writeProof(ctx.root, "All checks pass.\n");
  const { paseo, created } = fakePaseo({ "q-1": { status: "idle" } });
  const sent: { id: string; text: string }[] = [];
  paseo.send = async (id, text) => void sent.push({ id, text });
  let clock = Date.parse("2026-12-05T20:00:00Z");
  paseo.now = () => clock;
  // Several passes inside the stall window: one nudge, no second Test seat, no attempt spent.
  for (let pass = 0; pass < 3; pass++) {
    clock += 60_000;
    const result = await runFactoryTick(ctx.root, paseo);
    assert.equal(result.kind, "waiting");
    assert.match((result as { why: string }).why, /idle with no verdict/);
  }
  assert.equal(created.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "q-1");
  assert.match(sent[0].text, /\.harness\/state\.md/);
  assert.equal(field(ctx.stateFile, "agent"), "q-1");
  // Past the stall timeout the seat is replaced once, and the old agent is retired so nothing adopts it back.
  clock += 11 * 60_000;
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(field(ctx.stateFile, "phase"), "test");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
  assert.equal(created[0].labels["factory-phase"], "test");
  assert.equal(created[0].labels["loop-round"], "1");
  assert.equal(field(ctx.stateFile, "retired_agents"), "q-1");
});

// A QA seat agent for s1 as the daemon lists it.
const qaListed = (id: string, status = "idle", round = "1") => ({
  id,
  status,
  labels: { kind: "factory-seat", seat: "qa", slice: "s1", mission: "m1", "factory-phase": "test", "loop-round": round },
});

test("a live QA seat the daemon lists for the slice is adopted, so no second Test seat starts", async () => {
  for (const status of ["idle", "running"]) {
    const { ctx } = testSlice("implement-done", "");
    const { paseo, created } = fakePaseo({ "i-1": { status: "idle" }, "q-9": { status } }, { list: [qaListed("q-9", status)] });
    assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "alive", slice: "s1", agent: "q-9" });
    assert.equal(created.length, 0);
    assert.equal(field(ctx.stateFile, "agent"), "q-9");
    assert.equal(field(ctx.stateFile, "seat"), "qa");
  }
});

test("a retired, archived or other-round QA seat in the daemon's list is not adopted", async () => {
  const lists = [
    { list: [qaListed("q-9")], state: "retired_agents: q-9" },
    { list: [{ ...qaListed("q-9"), archivedAt: "2026-12-05" }], state: "" },
    { list: [qaListed("q-9", "idle", "2")], state: "" },
    { list: [{ ...qaListed("q-9"), labels: { ...qaListed("q-9").labels, slice: "s2" } }], state: "" },
  ];
  for (const { list, state } of lists) {
    const { ctx } = testSlice("implement-done", "");
    if (state) writeFrontmatter(ctx.stateFile, { retired_agents: "q-9" });
    const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } }, { list });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
    assert.equal(created.length, 1);
  }
});

test("two ticks at once start one QA seat", async () => {
  const { ctx } = testSlice("implement-done", "");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  const results = await Promise.all([runFactoryTick(ctx.root, paseo), runFactoryTick(ctx.root, paseo)]);
  assert.deepEqual(results.map((result) => result.kind).sort(), ["idle", "restarted"]);
  assert.equal(created.length, 1);
});

test("a tick lock held by another live process stops the tick; a dead or old one is taken over and released", async () => {
  const { ctx } = testSlice("implement-done", "");
  const lock = join(ctx.root, ".harness", "factory", ".tick.lock");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  const held = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, held.paseo), { kind: "idle" });
  assert.equal(held.created.length, 0);

  for (const stale of [{ pid: 2 ** 22 + 7, at: new Date().toISOString() }, { pid: process.pid, at: "2026-01-01T00:00:00Z" }]) {
    writeFileSync(lock, JSON.stringify(stale));
    writeFrontmatter(ctx.stateFile, { agent: null, seat: null });
    const free = fakePaseo({ "i-1": { status: "idle" } });
    assert.equal((await runFactoryTick(ctx.root, free.paseo)).kind, "restarted");
    assert.equal(free.created.length, 1);
    assert.equal(existsSync(lock), false);
  }
});

test("a QA verdict on a head the branch has moved past is cleared and QA runs again on the current head", async () => {
  const { ctx } = testSlice("test-done");
  writeProof(ctx.root, "All checks pass.\n");
  const repo = gitWorktree(ctx.worktree);
  const seen = repo.commit("build round 1");
  writeFrontmatter(ctx.stateFile, { seat_head: seen });
  const now = repo.commit("a later commit on the slice branch");
  const { paseo, created } = fakePaseo({ "q-1": { status: "idle" } });
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, new RegExp(`covers ${seen.slice(0, 8)}.*head is ${now.slice(0, 8)}`));
  assert.equal(field(ctx.stateFile, "phase"), "test");
  assert.equal(field(ctx.stateFile, "agent"), undefined);
  assert.match(readFileSync(join(ctx.worktree, ".harness", "state.md"), "utf8"), /## Status\nimplement-done/);
  assert.equal(created.length, 0);
  // The next pass starts one QA seat, stamped with the current head.
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
  assert.equal(field(ctx.stateFile, "seat_head"), now);
});

test("a QA verdict on the current head moves the slice to review", async () => {
  const { ctx } = testSlice("test-done");
  writeProof(ctx.root, "All checks pass.\n");
  const repo = gitWorktree(ctx.worktree);
  writeFrontmatter(ctx.stateFile, { seat_head: repo.commit("build round 1") });
  const { paseo } = fakePaseo({ "q-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "review" });
});

const evidenceOn = (root: string) => put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), "---\nevidence_check: on\n---\nOutcome: one slice lands.\n");

// A slice back in test with no QA seat and no verdict on the worktree, whose state records QA's test-done for `recorded`.
function backInTest(recorded: (repo: ReturnType<typeof gitWorktree>) => string) {
  const { ctx } = testSlice("implement-done", "");
  writeProof(ctx.root, "All checks pass.\n");
  const repo = gitWorktree(ctx.worktree);
  writeFrontmatter(ctx.stateFile, { verdict: "test-done", qa_verdict_head: recorded(repo) });
  return { ctx, repo };
}

test("evidence_check: same head, QA's test-done already recorded: no QA seat, the slice goes on to review", async () => {
  const { ctx } = backInTest((git) => git.commit("build round 1"));
  evidenceOn(ctx.root);
  const head = field(ctx.stateFile, "qa_verdict_head");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "review" });
  assert.equal(created.length, 0, "no QA seat");
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(field(ctx.stateFile, "qa_verdict_head"), head);
});

test("evidence_check: head changed since QA's test-done: QA runs again", async () => {
  const { ctx, repo } = backInTest((git) => git.commit("build round 1"));
  evidenceOn(ctx.root);
  repo.commit("a fix after QA passed");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
});

test("without evidence_check, QA runs again even on the head it already passed", async () => {
  const { ctx } = backInTest((git) => git.commit("build round 1"));
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
});

test("test-failed goes back to build as Implement round 2 with the failing checks in its prompt, never fix", async () => {
  const { ctx, story } = testSlice("test-failed\n- widget renders blank\nnpm test: 2 failing");
  const { paseo, created } = fakePaseo({ "q-1": { status: "idle" }, "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].labels, sliceLabels("implement", "2"));
  assert.match(created[0].prompt, /widget renders blank/);
  assert.match(created[0].prompt, /npm test: 2 failing/);
  assert.equal(field(story, "step"), "implement");
  assert.equal(field(story, "round"), "2");
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(field(ctx.stateFile, "seat"), "builder");
});

test("test-failed waits while the QA seat is mid-turn", async () => {
  const { ctx } = testSlice("test-failed\nwidget renders blank");
  const { paseo, created } = fakePaseo({ "q-1": { status: "running" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "alive");
  assert.equal(created.length, 0);
  assert.equal(field(ctx.stateFile, "phase"), "test");
});

test("entering review launches the loop's Review step with the slice's labels, as the reviewer", async () => {
  const { ctx, story } = reviewSlice("test-done", { entering: true });
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.equal(created[0].cwd, ctx.worktree);
  assert.deepEqual(created[0].labels, { ...sliceLabels("review"), seat: "reviewer" });
  assert.equal(field(story, "step"), "review");
  assert.equal(field(story, "round"), "1");
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(field(ctx.stateFile, "seat"), "reviewer");
  assert.equal(field(ctx.stateFile, "agent"), "new-1");
});

test("a running reviewer whose story step was rewritten gets no second reviewer", async () => {
  const { ctx, story } = reviewSlice("review-running");
  writeFrontmatter(story, { step: "rea-scout" });
  const { paseo, created } = fakePaseo({ "r-1": { status: "running" } });
  for (let pass = 0; pass < 2; pass++) assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "alive", slice: "s1", agent: "r-1" });
  assert.equal(created.length, 0);
  assert.equal(field(ctx.stateFile, "agent"), "r-1");
});

test("a review with open findings goes back to build as Implement round 2", async () => {
  const { ctx, story } = reviewSlice("review-done", { findings: OPEN });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].labels, sliceLabels("implement", "2"));
  assert.equal(field(story, "step"), "implement");
  assert.equal(field(story, "round"), "2");
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(field(ctx.stateFile, "seat"), "builder");
});

test("a clean review on a scout slice steers once over repeated passes, sets ready: review and opens no PR", async () => {
  const { ctx } = reviewSlice("review-done", { kind: "scout", findings: "- [x] blocking: server/x.ts:1 — wrong — fixed" });
  const { paseo, created, commits } = fakePaseo({ "r-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const ship = shipPorts(paseo, null);
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(steers.length, 1);
  assert.equal(ship.opened.length, 0);
  assert.match(steers[0], /s1/);
  assert.equal(field(ctx.stateFile, "ready"), "review");
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(field(ctx.stateFile, "pr"), undefined);
  assert.equal(created.length + commits.length, 0);
});

test("a clean review on a ship slice goes to ship, with no steer and no seat", async () => {
  const { ctx } = reviewSlice("review-done", { findings: "- [x] blocking: server/x.ts:1 — wrong — fixed" });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "ship" });
  assert.equal(field(ctx.stateFile, "phase"), "ship");
  assert.equal(field(ctx.stateFile, "ready"), undefined);
  assert.equal(created.length + steers.length, 0);
});

test("a review waits while the reviewer is mid-turn or has written no marker", async () => {
  const running = reviewSlice("review-done", { findings: OPEN });
  const a = fakePaseo({ "r-1": { status: "running" } });
  assert.equal((await runFactoryTick(running.ctx.root, a.paseo)).kind, "alive");
  assert.equal(a.created.length, 0);

  const idle = reviewSlice("review-running", { findings: OPEN });
  const b = fakePaseo({ "r-1": { status: "idle", labels: { kind: "factory-seat", seat: "reviewer", "factory-slice": "s1", "factory-mission": "m1", "loop-step": "review" } } });
  assert.equal((await runFactoryTick(idle.ctx.root, b.paseo)).kind, "restarted");
  assert.equal(field(idle.ctx.stateFile, "phase"), "review");
  assert.equal(b.created.length, 1);
});

// A follow-up slice (it reuses a parent's worktree): its own verdict file holds QA's test-done, and the loop's Review step
// wrote its verdict in the shared `.harness/state.md`, as the step prompt tells it to.
function followUpReview(kind: string, findings: string) {
  const { ctx, story } = reviewSlice("review-done", { kind, findings });
  writeFrontmatter(ctx.stateFile, { follow_up_of: "s0" });
  shareParentWorktree(ctx);
  put(join(ctx.worktree, ".harness", "factory-slices", "s1", "state.md"), "# S\n\n## Status\ntest-done\n");
  writeProof(ctx.root, "All checks pass.\n");
  return { ctx, story };
}
const CLEAN = "- [x] blocking: server/x.ts:1 — wrong — fixed";

test("a follow-up scout's clean review-done is picked up: ready for the manager, with the reviewer seat cleared", async () => {
  const { ctx } = followUpReview("scout", CLEAN);
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "ready"), "review");
  assert.equal(field(ctx.stateFile, "seat"), undefined);
  assert.equal(field(ctx.stateFile, "agent"), undefined);
  assert.equal(steers.length, 1);
  assert.equal(created.length, 0);
});

test("a follow-up ship slice's clean review-done moves it to ship", async () => {
  const { ctx } = followUpReview("ship", CLEAN);
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "ship" });
  assert.equal(created.length, 0);
});

test("a follow-up's shared verdict file written before its seat started is not taken for that seat's verdict", async () => {
  const { ctx } = testSlice("test-done");
  writeProof(ctx.root, "All checks pass.\n");
  writeFrontmatter(ctx.stateFile, { follow_up_of: "s0", seat_started: new Date(Date.now() + 60 * 60_000).toISOString() });
  shareParentWorktree(ctx);
  put(join(ctx.worktree, ".harness", "factory-slices", "s1", "state.md"), "# S\n\n## Status\nimplement-done\n");
  const sent: string[] = [];
  const { paseo, created } = fakePaseo({ "q-1": { status: "idle" } });
  paseo.send = async (_id, text) => void sent.push(text);
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.equal(field(ctx.stateFile, "phase"), "test");
  assert.equal(created.length, 0);
  assert.match(sent[0], /\.harness\/factory-slices\/s1\/state\.md/);
});

test("evidence_check: a clean review records its head; same head with review-done recorded: no reviewer, on to ship", async () => {
  const done = reviewSlice("review-done", { findings: CLEAN });
  evidenceOn(done.ctx.root);
  const head = gitWorktree(done.ctx.worktree).commit("round 1");
  writeFrontmatter(done.ctx.stateFile, { seat_head: head });
  assert.deepEqual(await runFactoryTick(done.ctx.root, fakePaseo({ "r-1": { status: "idle" } }).paseo), { kind: "advanced", slice: "s1", phase: "ship" });
  assert.equal(field(done.ctx.stateFile, "review_done_head"), head);

  // Back in review on that head (QA skipped on the same head): Review is not launched again.
  const { ctx } = reviewSlice("test-done", { entering: true });
  evidenceOn(ctx.root);
  writeFrontmatter(ctx.stateFile, { review_done_head: gitWorktree(ctx.worktree).commit("round 1") });
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "ship" });
  assert.equal(created.length, 0, "no reviewer seat");
});

test("evidence_check: head changed since the clean review: Review runs again", async () => {
  const { ctx } = reviewSlice("test-done", { entering: true });
  evidenceOn(ctx.root);
  const repo = gitWorktree(ctx.worktree);
  writeFrontmatter(ctx.stateFile, { review_done_head: repo.commit("round 1") });
  repo.commit("a fix after the review");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "reviewer");
});

test("without evidence_check a clean review records no head and Review launches as before", async () => {
  const done = reviewSlice("review-done", { findings: CLEAN });
  writeFrontmatter(done.ctx.stateFile, { seat_head: gitWorktree(done.ctx.worktree).commit("round 1") });
  await runFactoryTick(done.ctx.root, fakePaseo({ "r-1": { status: "idle" } }).paseo);
  assert.equal(field(done.ctx.stateFile, "review_done_head"), undefined);
  const { ctx } = reviewSlice("test-done", { entering: true });
  writeFrontmatter(ctx.stateFile, { review_done_head: gitWorktree(ctx.worktree).commit("round 1") });
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
});

test("a review of a head the branch has moved past runs Review again on the current head", async () => {
  const { ctx } = reviewSlice("review-done", { findings: CLEAN });
  const repo = gitWorktree(ctx.worktree);
  const seen = repo.commit("round 1");
  writeFrontmatter(ctx.stateFile, { seat_head: seen });
  const now = repo.commit("a later commit on the slice branch");
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "reviewer");
  assert.equal(field(ctx.stateFile, "seat_head"), now);
  assert.equal(field(ctx.stateFile, "retired_agents"), "r-1");
  assert.equal(field(ctx.stateFile, "attempt"), "0");
});

test("a step launch waits while another seat agent the daemon runs for the slice is still at work", async () => {
  const { ctx } = reviewSlice("test-done", { entering: true });
  const list = [{ id: "r-7", status: "running", labels: { kind: "factory-seat", seat: "reviewer", "factory-slice": "s1", "factory-mission": "m1" } }];
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } }, { list });
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, /r-7 is still running/);
  assert.equal(created.length, 0);
});

test("a review still blocking at the round limit waits and moves nothing", async () => {
  const { ctx } = reviewSlice("review-done", { reviewRound: 3, findings: OPEN });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, /blocking/);
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(created.length, 0);
});

test("a dead reviewer is relaunched on Review in the same round with RESTART_LINE", async () => {
  const { ctx } = reviewSlice("review-running", { round: 2 });
  const { paseo, created } = fakePaseo({ "r-1": { status: "error" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.deepEqual(created[0].labels, { ...sliceLabels("review", "2"), seat: "reviewer" });
  assert.ok(created[0].prompt.includes(RESTART_LINE));
});

test("a reviewer that reads error once and idle on the second read is relaunched", async () => {
  const { ctx } = reviewSlice("review-running", { round: 2 });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } }, { stale: { "r-1": [{ status: "error" }] } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
});

test("a restart of an Implement round after test-failed still lists the failing checks", async () => {
  const { ctx } = testSlice("test-failed\nwidget renders blank");
  const known: Record<string, { status: string }> = { "q-1": { status: "idle" }, "i-1": { status: "idle" } };
  const { paseo, created } = fakePaseo(known);
  await runFactoryTick(ctx.root, paseo);
  known["new-1"].status = "error";
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 2);
  assert.ok(created[1].prompt.includes(RESTART_LINE));
  assert.match(created[1].prompt, /widget renders blank/);
});
