import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { MARKERS } from "../shared/story-method";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { sliceDir } from "./factory-layout";
import { runFactoryTick, type TickPaseo } from "./factory-tick";
import { createInitiativeLoop } from "./initiative-loop";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { RESTART_LINE } from "./story-steps";
import { UnresolvedMerge } from "./story-git";
import { readTuning, setTuning } from "./tuning";
import { loopRegistry, put, setup, fakePaseo, field, underFirstMission, withStory, sliceLabels, cycles, adoptedStory, managerFile, shipPorts, prAt, shipSlice, addSlice, perSlicePaseo, MERGED_AT, merged } from "./factory-tick-fixtures";

const FAILED = [{ name: "ci / test", url: "https://example.test/run/1", runId: "1" }];

test("entering ship opens the PR once over repeated passes and records it on the slice", async () => {
  const { ctx, story } = shipSlice();
  const { paseo, created } = fakePaseo();
  const ship = shipPorts(paseo, prAt("pending"));
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.opened.length, 1);
  assert.equal(ship.opened[0].cwd, ctx.worktree);
  assert.equal(ship.opened[0].input.id, "s1");
  assert.match(ship.opened[0].input.branch, /s1/);
  assert.equal(ship.opened[0].input.base, "origin/main");
  assert.equal(field(ctx.stateFile, "pr"), "7");
  assert.equal(field(story, "status"), "pr-open");
  assert.equal(field(ctx.stateFile, "phase"), "ship");
  assert.equal(created.length, 0);
});

test("a ship slice with a ticket key opens its PR under that key, and one without keeps its own id", async () => {
  const keyed = shipSlice({ jira: "ABC-1" });
  const fromStory = shipSlice({ story: "jira: ABC-2" });
  const plain = shipSlice();
  const opened = async (slice: { ctx: { root: string } }) => {
    const { paseo } = fakePaseo();
    const ship = shipPorts(paseo, prAt("pending"));
    await runFactoryTick(slice.ctx.root, paseo);
    return ship.opened.map((call) => [call.input.id, call.input.jira]);
  };
  assert.deepEqual(await opened(keyed), [["ABC-1", true]]);
  assert.deepEqual(await opened(fromStory), [["ABC-2", true]]);
  assert.deepEqual(await opened(plain), [["s1", false]]);
});

test("a PR that can't be opened waits and records no pr", async () => {
  const { ctx } = shipSlice();
  const { paseo } = fakePaseo();
  const ship = shipPorts(paseo, null);
  paseo.openPr = async () => {
    throw new Error("push rejected");
  };
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, /push rejected/);
  assert.equal(field(ctx.stateFile, "pr"), undefined);
  assert.equal(ship.pushed.length, 0);
});

test("a half-resolved merge blocks the slice with one steer, and the round is not counted failed", async () => {
  const { ctx } = shipSlice();
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const ship = shipPorts(paseo, null);
  paseo.openPr = async () => {
    throw new UnresolvedMerge("a merge is still in progress; unmerged files: a.txt");
  };
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(ctx.stateFile, "pr"), undefined);
  assert.equal(field(ctx.stateFile, "failed_rounds"), undefined);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /a\.txt/);
  assert.match(steers[0], /Finish or abort the merge/);
  assert.equal(ship.pushed.length, 0);
});

test("a Fix push refused for a half-resolved merge blocks the slice with one steer", async () => {
  const { ctx } = shipSlice({ pr: "7", marker: MARKERS.fixDone });
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  shipPorts(paseo, prAt("failing", "abc", FAILED));
  paseo.push = async () => {
    throw new UnresolvedMerge("conflict markers in search.ts");
  };
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(ctx.stateFile, "failed_rounds"), undefined);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /search\.ts/);
});

test("a seat still working in the slice's worktree holds the PR until it is idle", async () => {
  const { ctx } = shipSlice();
  const seat = { id: "seat-1", status: "running", cwd: ctx.worktree };
  const { paseo } = fakePaseo({}, { list: [seat] });
  const ship = shipPorts(paseo, prAt("pending"));
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, /seat is still working in its worktree \(seat-1\)/);
  assert.equal(ship.opened.length, 0);
  // The seat finishes: the next tick ships.
  seat.status = "idle";
  await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.opened.length, 1);
  assert.equal(field(ctx.stateFile, "pr"), "7");
});

test("a seat whose cwd has a trailing slash still holds the PR", async () => {
  const { ctx } = shipSlice();
  const seat = { id: "seat-1", status: "running", cwd: `${ctx.worktree}/` };
  const { paseo } = fakePaseo({}, { list: [seat] });
  const ship = shipPorts(paseo, prAt("pending"));
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.equal(ship.opened.length, 0);
});

test("a seat still working in the slice's worktree holds the CI fix push", async () => {
  const { ctx } = shipSlice({ pr: "7", marker: MARKERS.fixDone });
  const seat = { id: "seat-1", status: "initializing", cwd: ctx.worktree };
  const { paseo } = fakePaseo({}, { list: [seat, { id: "elsewhere", status: "running", cwd: "/elsewhere" }] });
  const ship = shipPorts(paseo, prAt("failing", "abc", FAILED));
  await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.pushed.length, 0);
  seat.status = "idle";
  await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.pushed.length, 1);
});

test("failing CI launches the Fix step once per failing head, with the failure report, as the builder", async () => {
  const { ctx, story } = shipSlice({ pr: "7" });
  const { paseo, created } = fakePaseo();
  const ship = shipPorts(paseo, prAt("failing", "abc", FAILED));
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].labels, sliceLabels("fix"));
  assert.match(created[0].prompt, /ci \/ test/);
  assert.match(created[0].prompt, /the widget test failed/);
  assert.equal(field(story, "fixed_sha"), "abc");
  assert.equal(field(story, "fix_attempts"), "1");
  assert.equal(field(ctx.stateFile, "agent"), "new-1");
  assert.equal(field(ctx.stateFile, "phase"), "ship");
  assert.equal(ship.opened.length, 0);
});

test("a new failing head after a pushed fix launches Fix again, and the attempts limit stops it with one steer", async () => {
  const { ctx, story } = shipSlice({ pr: "7", story: "fixed_sha: abc\nfix_attempts: 2" });
  put(join(ctx.worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ maxFixes: 2 }));
  const { paseo, created } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  shipPorts(paseo, prAt("failing", "def", FAILED));
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 0);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /still failing/);
  assert.equal(field(ctx.stateFile, "ready"), "ci");
  assert.equal(field(story, "fix_attempts"), "2");
});

test("fix-done pushes the fix once and goes back to watching", async () => {
  const { ctx } = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-done\nFix the widget test" });
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  const { paseo, created } = fakePaseo({ "f-1": { status: "idle" } });
  // CI still reports the old head until GitHub sees the push.
  const ship = shipPorts(paseo, prAt("failing", "abc", FAILED));
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.pushed.length, 1);
  assert.equal(ship.pushed[0].cwd, ctx.worktree);
  assert.match(ship.pushed[0].message, /Fix the widget test/);
  assert.equal(created.length, 0);
  assert.equal(field(ctx.stateFile, "agent"), undefined);
  // The new head fails too: the next Fix is attempt 2.
  ship.pr.current = prAt("failing", "def", FAILED);
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 1);
  assert.equal(ship.pushed.length, 1);
});

test("a running Fix agent is left alone, and a dead one is relaunched with RESTART_LINE", async () => {
  const running = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-running" });
  writeFileSync(running.ctx.stateFile, readFileSync(running.ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  const a = fakePaseo({ "f-1": { status: "running" } });
  const shipA = shipPorts(a.paseo, prAt("failing", "abc", FAILED));
  assert.equal((await runFactoryTick(running.ctx.root, a.paseo)).kind, "alive");
  assert.equal(a.created.length + shipA.pushed.length, 0);

  const dead = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-running" });
  writeFileSync(dead.ctx.stateFile, readFileSync(dead.ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  const b = fakePaseo({ "f-1": { status: "error" } });
  shipPorts(b.paseo, prAt("failing", "abc", FAILED));
  assert.equal((await runFactoryTick(dead.ctx.root, b.paseo)).kind, "restarted");
  assert.deepEqual(b.created[0].labels, sliceLabels("fix"));
  assert.ok(b.created[0].prompt.includes(RESTART_LINE));
});

test("a dead Fix agent under the first mission is not relaunched (keepDeadFix)", async () => {
  const dead = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-running" });
  writeFileSync(dead.ctx.stateFile, readFileSync(dead.ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  underFirstMission(dead.ctx.root);
  const { paseo, created } = fakePaseo({ "f-1": { status: "error" } });
  shipPorts(paseo, prAt("failing", "abc", FAILED));
  const result = await runFactoryTick(dead.ctx.root, paseo);
  assert.notEqual(result.kind, "restarted");
  assert.equal(created.length, 0);
});

test("a Fix agent that reads error once and idle on the second read is not relaunched", async () => {
  const stale = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-running" });
  writeFileSync(stale.ctx.stateFile, readFileSync(stale.ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  const c = fakePaseo({ "f-1": { status: "idle" } }, { stale: { "f-1": [{ status: "error" }] } });
  shipPorts(c.paseo, prAt("failing", "abc", FAILED));
  assert.equal((await runFactoryTick(stale.ctx.root, c.paseo)).kind, "waiting");
  assert.equal(c.created.length, 0);
});

test("a dead Fix agent is not confirmed while CI isn't failing", async () => {
  const stale = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-running" });
  writeFileSync(stale.ctx.stateFile, readFileSync(stale.ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  const queue = { "f-1": [{ status: "error" }, { status: "idle" }] };
  const c = fakePaseo({ "f-1": { status: "error" } }, { stale: queue });
  shipPorts(c.paseo, prAt("pending", "abc"));
  await runFactoryTick(stale.ctx.root, c.paseo);
  assert.equal(queue["f-1"].length, 1);
  assert.equal(c.created.length, 0);
});

test("pending CI waits and nothing is sent", async () => {
  const { ctx } = shipSlice({ pr: "7" });
  const { paseo, created } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const ship = shipPorts(paseo, prAt("pending"));
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "waiting");
  assert.equal(created.length + steers.length + ship.pushed.length + ship.opened.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), undefined);
});

for (const autoMerge of [false, true]) {
  test(`green CI steers the manager once and sets ready: ci, never merging (autoMerge ${autoMerge})`, async () => {
    const { ctx } = shipSlice({ pr: "7" });
    put(join(ctx.worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ autoMerge }));
    const { paseo, created } = fakePaseo();
    const steers: string[] = [];
    paseo.steer = async (line) => void steers.push(line);
    const ship = shipPorts(paseo, prAt("green"));
    for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
    assert.equal(steers.length, 1);
    assert.match(steers[0], /s1/);
    assert.match(steers[0], /https:\/\/example\.test\/pr\/7/);
    assert.equal(field(ctx.stateFile, "ready"), "ci");
    assert.equal(created.length + ship.pushed.length + ship.opened.length, 0);
  });
}

test("a green PR that conflicts with its base steers the manager once, naming the conflict, and sets ready: ci", async () => {
  const { ctx } = shipSlice({ pr: "7" });
  const { paseo, created } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const ship = shipPorts(paseo, { ...prAt("green"), conflicting: true });
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /s1/);
  assert.match(steers[0], /https:\/\/example\.test\/pr\/7/);
  assert.match(steers[0], /conflicts/);
  assert.doesNotMatch(steers[0], /CI is green/);
  assert.equal(field(ctx.stateFile, "ready"), "ci");
  assert.equal(created.length + ship.pushed.length + ship.opened.length, 0);
});

test("a failing PR that conflicts with its base steers once about the conflict, starts no Fix agent and sets ready: ci", async () => {
  const { ctx } = shipSlice({ pr: "7" });
  const { paseo, created } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const ship = shipPorts(paseo, { ...prAt("failing"), conflicting: true });
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /conflicts/);
  assert.equal(field(ctx.stateFile, "ready"), "ci");
  assert.equal(created.length + ship.pushed.length + ship.opened.length, 0);
});

test("after a fresh compact hands the story to the new agent, the next pass starts no second one", async () => {
  const ctx = setup("agent: a1\nattempt: 1");
  const story = withStory(ctx, "step: implement\nround: 1\nagent: a1\nstatus: implementing", "implement-running", cycles(false));
  // The compact archived a1; f1 is the live replacement, carrying a1's labels.
  const { paseo, created } = fakePaseo({ a1: { status: "closed", archivedAt: "now" }, f1: { status: "running" } });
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
  await initiative.handOver(sliceLabels("implement"), "a1", "f1");
  assert.equal(field(story, "agent"), "f1");
  assert.equal(field(ctx.stateFile, "agent"), "f1");

  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 0);
});

// An adopted story whose loop agent is still the story's `agent`: the slice carries it over, so the tick reads that agent's turn.
test("an adopted story with a running loop agent gets no second agent, and its idle implement-done is committed and moves to test", async () => {
  const ctx = setup("", "on", "spec");
  adoptedStory(ctx, "step: implement\nround: 1\nagent: l-1\nstatus: implementing", "implement-running", cycles(true));
  const known: Record<string, { status: string }> = { "l-1": { status: "running" } };
  const { paseo, created, commits } = fakePaseo(known);
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "advanced");
  assert.equal(field(ctx.stateFile, "agent"), "l-1");
  assert.equal(field(ctx.stateFile, "seat"), "builder");
  for (let pass = 0; pass < 2; pass++) assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "alive", slice: "s1", agent: "l-1" });
  known["l-1"].status = "idle";
  put(join(ctx.worktree, ".harness", "state.md"), `# S\n\n## Status\nimplement-done\n${cycles(true)}`);
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(commits.length, 1);
  assert.equal(created.length, 0);
});

test("an adopted reviewing story with a running reviewer gets no second Review agent", async () => {
  const ctx = setup("", "on", "spec");
  adoptedStory(ctx, "step: review\nround: 1\nagent: r-9\nstatus: reviewing", "review-running", cycles(true));
  const { paseo, created } = fakePaseo({ "r-9": { status: "running" } });
  await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "seat"), "reviewer");
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "alive", slice: "s1", agent: "r-9" });
  assert.equal(created.length, 0);
});

test("an adopted story with a Fix agent running on its open PR gets no second Fix agent", async () => {
  const ctx = setup("pr: 7\nkind: ship", "on", "spec");
  adoptedStory(ctx, "step: fix\nround: 1\nagent: f-9\nstatus: pr-open\npr: 7", "fix-running", `${cycles(true)}`);
  const { paseo, created } = fakePaseo({ "f-9": { status: "running" } });
  shipPorts(paseo, prAt("failing", "abc", FAILED));
  await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "agent"), "f-9");
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 0);
});

test("an adopted story with no worktree line gets the slice's, so the context watch can find it", async () => {
  const ctx = setup("", "on", "spec");
  const story = adoptedStory(ctx, "step: implement\nround: 1\nagent: l-1\nstatus: implementing", "implement-running", cycles(false));
  const { paseo } = fakePaseo({ "l-1": { status: "running" } });
  await runFactoryTick(ctx.root, paseo);
  assert.equal(field(story, "worktree"), ctx.worktree);
});

test("an adopted story keeps its workspace: the slice records the story's workspace when it has none", async () => {
  // The story was started in a Paseo workspace by the loop; the slice must keep seating agents there.
  const ctx = setup("", "on", "spec");
  adoptedStory(ctx, "step: implement\nround: 1\nagent: l-1\nstatus: implementing\nworkspace: wks_x", "implement-running", cycles(false));
  const { paseo } = fakePaseo({ "l-1": { status: "running" } });
  await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "workspace"), "wks_x");
});

function waitingSlice({ extra = "", story = "" } = {}) {
  const ctx = setup(`kind: ship\npr: 7\nready: ci${extra ? `\n${extra}` : ""}`, "on", "ship");
  const file = withStory(ctx, `step: review${story ? `\n${story}` : ""}`, "review-done");
  return { ctx, story: file };
}

test("a ready ship slice whose PR merged is recorded on the slice and its story, with one steer, once", async () => {
  const { ctx, story } = waitingSlice();
  const { paseo, created } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  let reads = 0;
  const ship = shipPorts(paseo, merged());
  paseo.prStatus = async () => { reads++; return ship.pr.current; };
  for (let pass = 0; pass < 3; pass++) assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "idle" });
  assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  assert.equal(field(story, "status"), "merged");
  assert.equal(field(story, "merged_at"), MERGED_AT);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /s1/);
  assert.match(steers[0], /merged/);
  // A recorded merge leaves the watch: later passes read nothing and start nothing.
  assert.equal(reads, 1);
  assert.equal(created.length + ship.pushed.length + ship.opened.length, 0);
});

test("a merge that takes the mission over the repo's subtractLine records the slice's net lines and files one subtraction slice, with one more steer", async () => {
  // Arrange: the slice's worktree is a git checkout whose merge adds 100 source lines; an earlier slice carries 10, so
  // only the lines recorded at this merge cross the line of 50.
  const { ctx, story } = waitingSlice({ story: "base: main" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: ctx.worktree, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  mkdirSync(join(ctx.worktree, "server"));
  put(join(ctx.worktree, "server", "a.ts"), "x\n");
  git("add", "server");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "slice");
  put(join(ctx.worktree, "server", "a.ts"), "x\n".repeat(101));
  git("commit", "-q", "-am", "slice");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "merge slice", "slice");
  const mergeCommit = git("rev-parse", "HEAD");
  git("checkout", "-q", "slice");
  put(join(ctx.root, ".orchestrator", "pipeline.json"), JSON.stringify({ subtractLine: 50 }));
  put(join(sliceDir(ctx.root, "m1", "s0"), "state.md"), `---\nphase: done\nrun: off\nmerged: 2026-11-01T10:00:00Z\nnet_lines: 10\n---\n`);
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  shipPorts(paseo, { ...merged(), mergeCommit });

  // Act
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);

  // Assert: net_lines recorded on the slice and its story (fails if the record call is dropped), and the gate filed once
  assert.equal(field(ctx.stateFile, "net_lines"), "100");
  assert.equal(field(story, "net_lines"), "100");
  const filed = join(sliceDir(ctx.root, "m1", "subtract"), "state.md");
  assert.equal(field(filed, "shape"), "subtract");
  assert.equal(field(filed, "kind"), "ship");
  assert.equal(steers.filter((line) => /ubtraction/.test(line)).length, 1);
  assert.equal(steers.filter((line) => /merged/.test(line)).length, 1);
});

test("a ready ship slice whose PR is still open changes nothing", async () => {
  const { ctx, story } = waitingSlice();
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  let reads = 0;
  const ship = shipPorts(paseo, prAt("green"));
  paseo.prStatus = async () => { reads++; return ship.pr.current; };
  await runFactoryTick(ctx.root, paseo);
  assert.equal(reads, 1);
  assert.equal(field(ctx.stateFile, "merged"), undefined);
  assert.equal(field(ctx.stateFile, "ready"), "ci");
  assert.equal(field(story, "status"), "todo");
  assert.equal(steers.length, 0);
});

test("a ready ship slice whose PR was closed without merging is blocked with one steer", async () => {
  const { ctx } = waitingSlice();
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  shipPorts(paseo, prAt("closed"));
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(ctx.stateFile, "merged"), undefined);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /closed without merging/);
});

// Ticket ports for a merged slice: `closed` records each key, `result` is what the close returns, `on` is the closeOnMerge answer.
function ticketPorts(paseo: TickPaseo, on = true) {
  const ticket = { closed: [] as string[], result: { ok: true, error: null } as { ok: boolean; error: string | null }, on, cwds: [] as string[] };
  paseo.closeTicket = async (key) => { ticket.closed.push(key); return ticket.result; };
  paseo.closeOnMerge = async (cwd) => { ticket.cwds.push(cwd); return ticket.on; };
  return ticket;
}

for (const [where, args, key] of [
  ["its state.md", { extra: "jira: ABC-1" }, "ABC-1"],
  ["only its story", { story: "jira: ABC-2" }, "ABC-2"],
  ["both, the slice's own winning", { extra: "jira: ABC-1", story: "jira: ABC-2" }, "ABC-1"],
] as const) {
  test(`a merged slice with a ticket key in ${where} closes that ticket once and says so`, async () => {
    const { ctx } = waitingSlice(args);
    const { paseo } = fakePaseo();
    const steers: string[] = [];
    paseo.steer = async (line) => void steers.push(line);
    shipPorts(paseo, merged());
    const ticket = ticketPorts(paseo);
    for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
    assert.deepEqual(ticket.closed, [key]);
    assert.deepEqual(ticket.cwds, [ctx.worktree]);
    assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
    assert.equal(steers.length, 1);
    assert.match(steers[0], new RegExp(`${key} closed`));
  });
}

test("a merged slice closes no ticket when closeOnMerge is off or it has no valid key, and is still recorded merged", async () => {
  for (const [args, on] of [[{ extra: "jira: ABC-1" }, false], [{}, true], [{ extra: "jira: nope" }, true]] as const) {
    const { ctx } = waitingSlice(args);
    const { paseo } = fakePaseo();
    shipPorts(paseo, merged());
    const ticket = ticketPorts(paseo, on);
    await runFactoryTick(ctx.root, paseo);
    assert.deepEqual(ticket.closed, []);
    assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  }
});

test("a failed ticket close writes nothing and steers nothing, and the next pass tries again", async () => {
  const { ctx, story } = waitingSlice({ extra: "jira: ABC-1" });
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  shipPorts(paseo, merged());
  const ticket = ticketPorts(paseo);
  ticket.result = { ok: false, error: "Jira is down" };
  await runFactoryTick(ctx.root, paseo);
  assert.deepEqual(ticket.closed, ["ABC-1"]);
  assert.equal(field(ctx.stateFile, "merged"), undefined);
  assert.equal(field(story, "status"), "todo");
  assert.equal(steers.length, 0);
  // Jira is back: the retry closes it and records the merge.
  ticket.result = { ok: true, error: null };
  await runFactoryTick(ctx.root, paseo);
  assert.deepEqual(ticket.closed, ["ABC-1", "ABC-1"]);
  assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  assert.equal(steers.length, 1);
});

// A second slice waiting on its merge, after the first: `s2` has no worktree of its own.
const addWaiting = (ctx: { root: string }) => addSlice(ctx.root, "s2", "kind: ship\npr: 8\nready: ci", "ship");

test("a ticket close that throws is a failed close too, and does not stop the pass", async () => {
  const { ctx } = waitingSlice({ extra: "jira: ABC-1" });
  const second = addWaiting(ctx);
  const { paseo } = fakePaseo();
  shipPorts(paseo, merged());
  const ticket = ticketPorts(paseo);
  paseo.closeTicket = async (key) => {
    ticket.closed.push(key);
    throw new Error("network");
  };
  await runFactoryTick(ctx.root, paseo);
  assert.deepEqual(ticket.closed, ["ABC-1"]);
  assert.equal(field(ctx.stateFile, "merged"), undefined);
  assert.equal(field(second, "merged"), MERGED_AT);
});

test("a named story that already has a worktree line still gets the new workspace written into its frontmatter", async () => {
  // Arrange: a fresh slice naming a story that has `worktree` but no `workspace`.
  const ctx = setup("", "on", "spec");
  rmSync(ctx.worktree, { recursive: true });
  const story = join(ctx.root, "story.md");
  put(story, "---\ntitle: Named\nstatus: todo\nworktree: /old/wt\n---\n\nBody.\n");
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("\n---\n", `\nstory: ${story}\n---\n`));
  const { paseo } = fakePaseo();

  // Act
  await runFactoryTick(ctx.root, paseo);

  // Assert: the story carries the slice's workspace, and keeps the worktree line it had.
  assert.equal(field(story, "workspace"), field(ctx.stateFile, "workspace"));
  assert.ok(field(story, "workspace"));
  assert.equal(field(story, "worktree"), "/old/wt");
});

test("a settings read that throws leaves that slice to the next pass and does not stop the others", async () => {
  const { ctx } = waitingSlice({ extra: "jira: ABC-1" });
  const second = addWaiting(ctx);
  const { paseo } = fakePaseo();
  shipPorts(paseo, merged());
  const ticket = ticketPorts(paseo);
  paseo.closeOnMerge = async () => {
    throw new Error("settings unreadable");
  };
  await runFactoryTick(ctx.root, paseo);
  assert.deepEqual(ticket.closed, []);
  assert.equal(field(ctx.stateFile, "merged"), undefined);
  assert.equal(field(second, "merged"), MERGED_AT);
});

test("a steer that throws after the merge is recorded does not undo it or stop the other slices", async () => {
  const { ctx } = waitingSlice();
  const second = addWaiting(ctx);
  const { paseo } = fakePaseo();
  shipPorts(paseo, merged());
  paseo.steer = async () => {
    throw new Error("manager unreachable");
  };
  await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  assert.equal(field(second, "merged"), MERGED_AT);
});

// Model routing at merge: the merged slice's repo holds 20 usual high-risk stories (two review rounds each), 10 "stronger" trial
// stories on p_strong with none, and 12 stories merged after profile.review was promoted to p_cheap, all of which failed review.
function seedRouting(root: string) {
  const stories = join(root, ".harness", "initiatives", "demo", "phases", "1-meter", "stories");
  const trial = JSON.stringify({ step: "implement", dir: "stronger", profile: "p_strong", from: "cursor/composer-2.5" });
  const story = (n: number, at: string, extra: string) => put(join(stories, `${n}.md`), `---\nid: R${n}\ntitle: Seed\nstatus: merged\nmerged_at: ${at}\nvariance: {"costUsd":1}\n${extra}---\n\n## Goal\n\nDone.\n`);
  for (let i = 0; i < 20; i++) story(i, `2026-11-${String(i + 1).padStart(2, "0")}T01:00:00.000Z`, "second_review: x\nreview_rounds: 2\n");
  for (let i = 0; i < 10; i++) story(100 + i, `2026-11-25T01:${String(i).padStart(2, "0")}:00.000Z`, `route_trial: ${trial}\nsecond_review: x\n`);
  setTuning(root, "profile.review", "p_cheap", "trials won", "2026-11-26T00:00:00.000Z");
  for (let i = 0; i < 12; i++) story(200 + i, `2026-11-30T${String(i + 1).padStart(2, "0")}:00:00.000Z`, "review_rounds: 3\nfix_attempts: 1\n");
}
const overrides = (root: string) => readTuning(root).overrides;

test("a merged Orchestrator slice rolls back a worse promotion, then promotes the trialled high-risk profile", async () => {
  // Arrange: a ship slice whose PR merged, in a repo with a worse promotion and 10 winning trials.
  const { ctx } = waitingSlice();
  seedRouting(ctx.root);
  const { paseo } = fakePaseo();
  shipPorts(paseo, merged());

  // Act
  await runFactoryTick(ctx.root, paseo);

  // Assert: the merge is recorded, the worse promotion is put back and the winning trials' key is promoted.
  assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  assert.equal(overrides(ctx.root)["profile.review"], undefined);
  assert.equal(overrides(ctx.root)["profileHighRisk.implement"], "p_strong");
});

test("a merged slice changes no tuning when seat_route_ladder is off or the slice is not on the Orchestrator repo", async () => {
  // Arrange: the same seeded repo, once with the ladder switched off and once with another repo's package name.
  const off = waitingSlice();
  seedRouting(off.ctx.root);
  put(managerFile(off.ctx.root), "---\nmodel: cursor/composer-2.5\nseat_route_ladder: off\n---\n");
  const other = waitingSlice();
  seedRouting(other.ctx.root);
  writeFileSync(join(other.ctx.root, "package.json"), JSON.stringify({ name: "quickpress" }));

  // Act
  for (const { ctx } of [off, other]) {
    const { paseo } = fakePaseo();
    shipPorts(paseo, merged());
    await runFactoryTick(ctx.root, paseo);
  }

  // Assert: both merges are recorded, and the tuning file is as seeded: the worse promotion stays, nothing new is promoted.
  for (const { ctx } of [off, other]) {
    assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
    assert.equal(overrides(ctx.root)["profile.review"], "p_cheap");
    assert.equal(overrides(ctx.root)["profileHighRisk.implement"], undefined);
  }
});

test("a merged slice whose worktree is gone is still recorded and its ticket closed, reading the PR from the repo root", async () => {
  const { ctx } = waitingSlice({ extra: "jira: ABC-1" });
  rmSync(ctx.worktree, { recursive: true });
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const cwds: string[] = [];
  paseo.prStatus = async (cwd) => { cwds.push(cwd); return merged(); };
  const ticket = ticketPorts(paseo);
  await runFactoryTick(ctx.root, paseo);
  assert.deepEqual(cwds, [ctx.root]);
  assert.deepEqual(ticket.closed, ["ABC-1"]);
  assert.deepEqual(ticket.cwds, [ctx.root]);
  assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  assert.equal(steers.length, 1);
});

test("after a pass the digest reflects the phase the pass left, even when a slice's pass throws", async () => {
  // Arrange: a spec slice that advances to build, and a second slice whose agent can't be started.
  const { root } = setup("", "on", "spec");
  const otherTree = join(root, "wt2");
  mkdirSync(otherTree);
  addSlice(root, "s2", `worktree: ${otherTree}`, "build");
  const { paseo } = perSlicePaseo();
  const started = paseo.agents.create;
  paseo.agents.create = async (request) => {
    if (request.cwd === otherTree) throw new Error("no capacity for s2");
    return started(request);
  };

  // Act
  await runFactoryTick(root, paseo);

  // Assert: the digest exists and shows s1 at build.
  const digest = readFileSync(join(root, ".harness", "factory", "digest.md"), "utf8");
  assert.match(digest, /m1\/s1: phase build/);
});

// Permission prompts on a live seat: answered in the slice's scope, reported to the manager otherwise.
