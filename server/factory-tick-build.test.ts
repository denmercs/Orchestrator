import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { branchName } from "../shared/naming";
import { MARKERS } from "../shared/story-method";
import { sliceDir } from "./factory-layout";
import { steerManager, type ManagerPaseo } from "./factory-manager";
import { runFactoryTick } from "./factory-tick";
import { writeFrontmatter } from "./harness-layout";
import { APPROVE_MESSAGE } from "./gate-actions";
import { RESTART_LINE } from "./story-steps";
import { roots, put, setup, shareParentWorktree, fakePaseo, field, withStory, sliceLabels, cycles, adoptedStory, managerFile, testSlice } from "./factory-tick-fixtures";

test("entering build launches Plan in the worktree with the slice's labels and records the agent", async () => {
  const ctx = setup("");
  const story = withStory(ctx, "", "todo");
  const { paseo, created } = fakePaseo();
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.equal(created[0].cwd, ctx.worktree);
  assert.deepEqual(created[0].labels, sliceLabels("plan"));
  assert.match(created[0].prompt, /Add the widget\./);
  assert.equal(field(story, "step"), "plan");
  assert.equal(field(story, "agent"), "new-1");
  assert.equal(field(ctx.stateFile, "agent"), "new-1");
  assert.equal(field(ctx.stateFile, "phase"), "build");
});

// A story file with the loop's own id and title, named by slice s1.
function namedStory(ctx: { root: string; stateFile: string }, extra = "") {
  const file = join(ctx.root, "story.md");
  put(file, `---\nid: S8\ntitle: Factory start paths\nstatus: todo\n${extra}---\n\nAdd the widget.\n`);
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", `---\nstory: ${file}\n`));
}

describe("loop-style names", () => {
  test("a slice naming a story titles its Plan session, workspace and QA seat from the story's id and title", async () => {
    // Arrange: build slice naming the story.
    const build = setup("");
    namedStory(build);
    put(join(build.worktree, ".harness", "state.md"), "# S\n\n## Status\ntodo\n");
    const planned = fakePaseo();

    // Act + Assert: Plan carries the loop's title.
    await runFactoryTick(build.root, planned.paseo);
    assert.equal(planned.created[0].title, "🔁 S8 · Plan — Factory start paths");

    // Arrange: spec slice with no workspace yet.
    const spec = setup("", "on", "spec");
    rmSync(spec.worktree, { recursive: true });
    namedStory(spec);
    const made = fakePaseo();
    made.projects.push({ projectId: "proj-repo", projectRootPath: spec.root });

    // Act + Assert: the fresh workspace is titled from the story, the branch still from the slice id.
    await runFactoryTick(spec.root, made.paseo);
    assert.equal(made.worktrees[0].title, "🔁 S8 — Factory start paths");
    assert.equal(made.worktrees[0].branchName, branchName({ title: "s1" }));

    // Arrange: test slice with no QA agent yet.
    const qaCtx = setup("", "on", "test");
    namedStory(qaCtx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing\n");
    put(join(qaCtx.worktree, ".harness", "state.md"), `# S\n\n## Status\nimplement-done\n${cycles(true)}`);
    const qa = fakePaseo({ "i-1": { status: "idle" } });

    // Act + Assert: the QA seat is titled like a loop Test step.
    await runFactoryTick(qaCtx.root, qa.paseo);
    assert.equal(qa.created[0].labels.seat, "qa");
    assert.equal(qa.created[0].title, "🔁 S8 · Test — Factory start paths");
  });

  test("a slice with no story keeps its slice id in the workspace and QA seat titles", async () => {
    const spec = setup("", "on", "spec");
    rmSync(spec.worktree, { recursive: true });
    const made = fakePaseo();
    made.projects.push({ projectId: "proj-repo", projectRootPath: spec.root });
    await runFactoryTick(spec.root, made.paseo);
    assert.equal(made.worktrees[0].title, "🔁 s1");

    const { ctx } = testSlice("implement-done", "");
    const qa = fakePaseo({ "i-1": { status: "idle" } });
    await runFactoryTick(ctx.root, qa.paseo);
    assert.match(qa.created[0].title, /^🔁 s1 · Test/);
  });
});

test("a slice whose story lives in an initiative is labelled with that initiative and the story's id", async () => {
  const ctx = setup("");
  withStory(ctx, "id: S7", "todo", "", join(ctx.root, ".harness", "initiatives", "init-a", "phases", "1-x", "stories", "01-y.md"));
  const { paseo, created } = fakePaseo();
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created[0].labels["loop-initiative"], "init-a");
  assert.equal(created[0].labels["loop-story"], "S7");
  // The launcher path tags the seat with the story's phase folder, so its rows carry `phase`.
  assert.equal(created[0].labels["loop-phase"], "1-x");
});

test("a slice whose initiative story has no id is labelled with the mission and the slice", async () => {
  const ctx = setup("");
  withStory(ctx, "", "todo", "", join(ctx.root, ".harness", "initiatives", "init-a", "phases", "1-x", "stories", "01-y.md"));
  const { paseo, created } = fakePaseo();
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created[0].labels["loop-initiative"], "m1");
  assert.equal(created[0].labels["loop-story"], "s1");
  assert.equal(created[0].labels["loop-phase"], undefined);
});

test("a diagnose-track story starts with Diagnose, not Plan", async () => {
  const ctx = setup("");
  withStory(ctx, "track: diagnose", "todo");
  const { paseo, created } = fakePaseo();
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-step"], "diagnose");
});

test("plan-done with the planner's turn ended launches Implement round 1", async () => {
  const ctx = setup("agent: p-1");
  const story = withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done", cycles(false));
  const { paseo, created } = fakePaseo({ "p-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.deepEqual(created[0].labels, { ...sliceLabels("implement"), "loop-cycles": "subagents" });
  assert.equal(field(story, "step"), "implement");
  assert.equal(field(ctx.stateFile, "phase"), "build");
});

test("plan-done moves nothing while the planner is still mid-turn", async () => {
  for (const status of ["running", "initializing"]) {
    const ctx = setup("agent: p-1");
    const story = withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done", cycles(false));
    const { paseo, created } = fakePaseo({ "p-1": { status } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "alive");
    assert.equal(created.length, 0);
    assert.equal(field(story, "step"), "plan");
  }
});

test("implement-done commits the work and moves the slice to test", async () => {
  const ctx = setup("agent: i-1");
  withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-done", cycles(true));
  const { paseo, created, commits } = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(commits.length, 1);
  assert.equal(commits[0].cwd, ctx.worktree);
  assert.equal(field(ctx.stateFile, "phase"), "test");
  assert.equal(created.length, 0);
});

describe("Implement as one parent with subagents", () => {
  test("a plan-done slice with three open cycles starts one parent session for all of them", async () => {
    const ctx = setup("agent: p-1");
    const story = withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done", cycles(false, false, false));
    const { paseo, created } = fakePaseo({ "p-1": { status: "idle" } });
    const result = await runFactoryTick(ctx.root, paseo);
    assert.equal(result.kind, "restarted");
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].labels, { ...sliceLabels("implement"), "loop-cycles": "subagents" });
    assert.equal(field(story, "cycles"), "subagents");
    assert.equal(field(ctx.stateFile, "agent"), "new-1");
  });

  test("a pass while the parent runs with cycles ticked keeps its agent, starts nothing and does not block", async () => {
    const ctx = setup("agent: i-1");
    withStory(ctx, "step: implement\nround: 1\ncycles: subagents\nagent: i-1\nstatus: implementing", "implement-running", cycles(true, true, false));
    const { paseo, created, commits } = fakePaseo({ "i-1": { status: "running" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "alive");
    assert.equal(created.length, 0);
    assert.equal(commits.length, 0);
    assert.equal(field(ctx.stateFile, "agent"), "i-1");
    assert.equal(field(ctx.stateFile, "ready"), undefined);
  });

  test("the parent's implement-done commits once and moves to test, without a second session", async () => {
    const ctx = setup("agent: i-1");
    withStory(ctx, "step: implement\nround: 1\ncycles: subagents\nagent: i-1\nstatus: implementing", "implement-done", cycles(true, true, true));
    const { paseo, created, commits } = fakePaseo({ "i-1": { status: "idle" } });
    assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "test" });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind !== "advanced", true);
    assert.equal(commits.length, 1);
    assert.equal(created.filter((spec) => spec.labels["loop-step"] === "implement").length, 0);
  });

  test("a parent that says implement-done with a cycle unticked waits and commits nothing", async () => {
    const ctx = setup("agent: i-1");
    withStory(ctx, "step: implement\nround: 1\ncycles: subagents\nagent: i-1\nstatus: implementing", "implement-done", cycles(true, false, true));
    const { paseo, commits } = fakePaseo({ "i-1": { status: "idle" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "waiting");
    assert.equal(commits.length, 0);
  });

  test("a dead parent restarts as a parent with only the cycles still open", async () => {
    const ctx = setup("agent: i-1");
    const story = withStory(ctx, "step: implement\nround: 1\ncycles: subagents\nagent: i-1\nstatus: implementing", "implement-running", cycles(true, false, false));
    const { paseo, created } = fakePaseo({ "i-1": { status: "error" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
    assert.equal(created.length, 1);
    assert.equal(created[0].labels["loop-cycles"], "subagents");
    assert.match(created[0].prompt, /Cycle 2/);
    assert.match(created[0].prompt, /Cycle 3/);
    assert.doesNotMatch(created[0].prompt, /Cycle 1 — part 1/);
    assert.equal(field(story, "cycles"), "subagents");
  });
});

test("implement-done with a cycle still open commits and launches the next Implement cycle", async () => {
  const ctx = setup("agent: i-1");
  const story = withStory(ctx, "step: implement\nround: 1\ncycle: 1\nagent: i-1\nstatus: implementing", "implement-done", cycles(true, false));
  const { paseo, created, commits } = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(commits.length, 1);
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(field(story, "cycle"), "2");
  assert.equal(created[0].labels["loop-step"], "implement");
});

test("implement-done stays in build while the builder is mid-turn, and when its cycle was never ticked", async () => {
  const running = setup("agent: i-1");
  withStory(running, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-done", cycles(true));
  const a = fakePaseo({ "i-1": { status: "running" } });
  assert.equal((await runFactoryTick(running.root, a.paseo)).kind, "alive");
  assert.equal(a.commits.length, 0);
  assert.equal(field(running.stateFile, "phase"), "build");

  const unticked = setup("agent: i-1");
  withStory(unticked, "step: implement\nround: 1\ncycle: 1\nagent: i-1\nstatus: implementing", "implement-done", cycles(false));
  const b = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(unticked.root, b.paseo)).kind, "waiting");
  assert.equal(b.commits.length, 0);
  assert.equal(field(unticked.stateFile, "phase"), "build");
});

test("a dead build agent is relaunched on its current step with RESTART_LINE and the refocus", async () => {
  const ctx = setup("agent: i-1\nattempt: 1");
  const story = withStory(ctx, "step: implement\nround: 2\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
  const { paseo, created } = fakePaseo({ "i-1": { status: "error" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].labels, sliceLabels("implement", "2"));
  assert.ok(created[0].prompt.includes(RESTART_LINE));
  assert.match(created[0].prompt, /Outcome: one slice lands\./);
  assert.match(created[0].prompt, /Ship the thing\./);
  assert.match(created[0].prompt, /still serve/);
  assert.equal(field(story, "agent"), "new-1");
  assert.equal(field(ctx.stateFile, "attempt"), "2");
});

test("a build agent that reads error once and idle on the second read is stale and relaunched", async () => {
  const ctx = setup("agent: i-1\nattempt: 1");
  withStory(ctx, "step: implement\nround: 2\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } }, { stale: { "i-1": [{ status: "error" }] } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.equal(field(ctx.stateFile, "attempt"), "2");
});

test("an adopted in-flight story with a dead agent maps to build, then the tick relaunches it once and never twice", async () => {
  const ctx = setup("agent: i-1\nattempt: 1", "on", "spec");
  const story = adoptedStory(ctx, "step: implement\nround: 2\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
  const known: Record<string, { status: string; labels?: Record<string, string> }> = { "i-1": { status: "error" } };
  const { paseo, created } = fakePaseo(known);
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "build" });
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(created.length, 0);
  assert.equal(field(story, "status"), "implementing");
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.deepEqual(created[0].labels, sliceLabels("implement", "2"));
  assert.ok(created[0].prompt.includes(RESTART_LINE));
  known["new-1"] = { status: "running", labels: sliceLabels("implement", "2") };
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "alive");
  assert.equal(created.length, 1);
});

test("an adopted story's step picks the phase: reviewing goes to review, pr-open to ship keeping the slice's pr, and plan to build", async () => {
  const phaseOf = async (story: string, state = "") => {
    const ctx = setup(state, "on", "spec");
    adoptedStory(ctx, story, "todo");
    const { paseo, created } = fakePaseo();
    const result = await runFactoryTick(ctx.root, paseo);
    assert.equal(created.length, 0);
    return { result, phase: field(ctx.stateFile, "phase"), pr: field(ctx.stateFile, "pr") };
  };
  assert.deepEqual(await phaseOf("step: review\nround: 1\nstatus: reviewing"), { result: { kind: "advanced", slice: "s1", phase: "review" }, phase: "review", pr: undefined });
  assert.equal((await phaseOf("step: plan\nround: 1\nstatus: planning")).phase, "build");
  assert.equal((await phaseOf("step: diagnose\nround: 1\nstatus: planning")).phase, "build");
  assert.deepEqual(await phaseOf("step: pr-open\npr: 12", "pr: 7"), { result: { kind: "advanced", slice: "s1", phase: "ship" }, phase: "ship", pr: "7" });
  assert.deepEqual(await phaseOf("step: pr\nstatus: pr-open\npr: 12"), { result: { kind: "advanced", slice: "s1", phase: "ship" }, phase: "ship", pr: "12" });
});

test("a named story with no step falls through to the normal spec handling", async () => {
  const ctx = setup("", "on", "spec");
  withStory(ctx, "", "todo");
  const { paseo } = fakePaseo();
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "build" });
});

test("an idle build agent on implement-running is relaunched on the same step", async () => {
  const ctx = setup("agent: i-1");
  withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
  const { paseo, created, commits } = fakePaseo({ "i-1": { status: "idle", labels: { kind: "factory-seat", seat: "builder", "factory-slice": "s1", "factory-mission": "m1", "loop-step": "implement" } } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(commits.length, 0);
  assert.equal(created.length, 1);
});

// A plan turn that ended without plan-done, with a live idle planner, and the manager steers and approvals the tick sends.
function planGate(extra = "") {
  const ctx = setup(`agent: p-1\n${extra}`);
  const story = withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-running", cycles(false));
  // withStory seeds `status: todo`; drop it so the story has the one status the gate rewrites.
  writeFileSync(story, readFileSync(story, "utf8").replace("status: todo\n", ""));
  const known = { "p-1": { status: "idle" } };
  const fake = fakePaseo(known);
  const steers: string[] = [];
  const sent: { agent: string; text: string }[] = [];
  fake.paseo.steer = async (line) => void steers.push(line);
  // The approval wakes the planner, as it does for real.
  fake.paseo.send = async (agent, text) => {
    sent.push({ agent, text });
    known["p-1"].status = "running";
  };
  return { ctx, story, fake, steers, sent, known };
}

test("a plan turn that ends without plan-done sets awaiting-approval and steers the manager once over three passes", async () => {
  const { ctx, story, fake, steers, sent } = planGate();
  for (let pass = 0; pass < 3; pass++) assert.equal((await runFactoryTick(ctx.root, fake.paseo)).kind, "waiting");
  assert.equal(field(story, "status"), "awaiting-approval");
  assert.equal(steers.length, 1);
  assert.match(steers[0], /s1/);
  assert.equal(fake.created.length + sent.length, 0);
});

test("approve: plan sends APPROVE_MESSAGE to the planner once, clears the field and puts the story back to planning", async () => {
  const { ctx, story, fake, steers, sent } = planGate();
  await runFactoryTick(ctx.root, fake.paseo);
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", "---\napprove: plan\n"));
  await runFactoryTick(ctx.root, fake.paseo);
  await runFactoryTick(ctx.root, fake.paseo);
  assert.deepEqual(sent, [{ agent: "p-1", text: APPROVE_MESSAGE }]);
  assert.equal(field(ctx.stateFile, "approve"), undefined);
  assert.equal(field(story, "status"), "planning");
  assert.equal(steers.length, 1);
});

test("an awaiting-approval plan without approve: plan sends nothing to the planner", async () => {
  const { ctx, fake, sent } = planGate();
  await runFactoryTick(ctx.root, fake.paseo);
  await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(sent.length, 0);
});

// A story the loop already parked as awaiting-approval, adopted by a slice with no manager yet: the steer goes through the real
// `steerManager` over fake agents, which creates the manager on the way.
function parkedPlan(steerResult: () => boolean = () => true) {
  const ctx = setup("agent: p-1", "on", "spec");
  const story = adoptedStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: awaiting-approval", "plan-running", cycles(false));
  const known: Record<string, { status: string }> = { "p-1": { status: "idle" } };
  const fake = fakePaseo(known);
  const managerSent: { id: string; text: string }[] = [];
  const managerCreated: string[] = [];
  const managerPaseo: ManagerPaseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => (known[id] ? { agent: known[id] } : null),
        send: async (text) => {
          managerSent.push({ id, text });
          return undefined;
        },
      }),
      create: async () => {
        const id = `mgr-${managerCreated.length + 1}`;
        managerCreated.push(id);
        known[id] = { status: "idle" };
        return { id };
      },
    },
  };
  fake.paseo.steer = async (line) => {
    const delivered = await steerManager(ctx.root, line, managerPaseo);
    return delivered && steerResult();
  };
  return { ctx, story, fake, managerSent, managerCreated };
}

test("a parked awaiting-approval story with no manager steers once through steerManager, creating the manager and recording steered: plan", async () => {
  const { ctx, fake, managerSent, managerCreated } = parkedPlan();
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, fake.paseo);
  // The first pass adopts the story and the next ones reach the gate: one manager, one steer, remembered on the slice.
  assert.deepEqual(managerCreated, ["mgr-1"]);
  assert.equal(managerSent.length, 1);
  assert.match(managerSent[0].text, /s1/);
  assert.equal(managerSent[0].id, "mgr-1");
  assert.match(readFileSync(managerFile(ctx.root), "utf8"), /agent: mgr-1/);
  assert.equal(field(ctx.stateFile, "steered"), "plan@p-1");
});

test("a plan-gate steer that is not delivered records nothing, so the next pass tries again", async () => {
  let deliver = false;
  const { ctx, fake, managerSent } = parkedPlan(() => deliver);
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(field(ctx.stateFile, "steered"), undefined);
  const attempts = managerSent.length;
  assert.ok(attempts >= 2);
  deliver = true;
  await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(field(ctx.stateFile, "steered"), "plan@p-1");
  await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(managerSent.length, attempts + 1);
});

test("approving a plan keeps steered plan@agent and sets plan_approved", async () => {
  const { ctx, story, fake, managerSent } = parkedPlan();
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(field(ctx.stateFile, "steered"), "plan@p-1");
  fake.paseo.send = async () => undefined;
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", "---\napprove: plan\n"));
  await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(field(ctx.stateFile, "steered"), "plan@p-1");
  assert.equal(field(ctx.stateFile, "plan_approved"), "on");
  assert.equal(field(story, "status"), "planning");
  assert.equal(managerSent.length, 1);
});

test("after plan approval without plan-done the gate holds plan-marker instead of re-steering", async () => {
  const { ctx, story, fake, steers, known } = planGate();
  await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(field(ctx.stateFile, "steered"), "plan@p-1");
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", "---\napprove: plan\n"));
  await runFactoryTick(ctx.root, fake.paseo);
  writeFrontmatter(story, { status: "awaiting-approval" });
  known["p-1"].status = "idle";
  assert.equal(field(ctx.stateFile, "plan_approved"), "on");
  const result = await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(result.kind, "waiting");
  assert.equal(field(ctx.stateFile, "hold"), "plan-marker");
  assert.equal(steers.filter((line) => /waiting for approval/i.test(line)).length, 1);
});

test("follow-up build reads plan-done from shared harness and launches implement without plan steer", async () => {
  const ctx = setup("agent: p-1\nfollow_up_of: parent");
  shareParentWorktree(ctx, "parent");
  const isolated = join(ctx.worktree, ".harness", "factory-slices", "s1", "state.md");
  mkdirSync(join(ctx.worktree, ".harness", "factory-slices", "s1"), { recursive: true });
  writeFileSync(isolated, "---\n---\n\n## Status\n\n");
  withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", MARKERS.planDone, cycles(false));
  const { paseo, created } = fakePaseo({});
  const steerLines: string[] = [];
  paseo.steer = async (line) => {
    steerLines.push(line);
  };
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-step"], "implement");
  assert.equal(steerLines.length, 0);
});

test("phase test in state with story step implement starts QA, not another Implement seat", async () => {
  const ctx = setup("", "on", "test");
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", "---\nseat:\nagent:\n"));
  withStory(ctx, "step: implement\nround: 1\nstatus: testing", MARKERS.implementDone, "");
  put(join(sliceDir(ctx.root, "m1", "s1"), "proof.md"), "## build-done\n\nShipped at head.\n");
  const { paseo, created } = fakePaseo({});
  await runFactoryTick(ctx.root, paseo);
  assert.ok(!created.some((c) => c.labels["loop-step"] === "implement"), String(created.map((c) => c.labels["loop-step"])));
  if (created.length) assert.equal(created[0].labels.seat, "qa");
});

test("quickpress-rea auto-approves plan gate without waking planner when Plan section exists", async () => {
  const root = mkdtempSync(join(tmpdir(), "tick-qp-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  const worktree = join(root, "wt");
  mkdirSync(worktree);
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship.\n");
  put(join(home, "missions", "quickpress-rea", "mission.md"), `Outcome: qp.\nrepo: ${root}\n`);
  put(
    join(home, "missions", "quickpress-rea", "pipeline.json"),
    JSON.stringify({ steps: { implement: { provider: "antigravity/gemini-helium", modeId: "full-access" } }, seats: {} }),
  );
  const dir = sliceDir(root, "quickpress-rea", "s1");
  put(join(dir, "spec.md"), "Add.\n");
  put(join(dir, "state.md"), `---\nphase: build\nrun: on\nworktree: ${worktree}\nagent: p-1\n---\n`);
  const ctx = { root, worktree, stateFile: join(dir, "state.md") };
  const story = join(root, "story.md");
  put(story, "---\ntitle: Widget\nstep: plan\nround: 1\nagent: p-1\nstatus: planning\n---\n\n");
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", `---\nstory: ${story}\n`));
  put(join(worktree, ".harness", "state.md"), `## Status\n\n## Plan\n\n1. Do the thing.\n${cycles(false)}`);
  const fake = fakePaseo({ "p-1": { status: "idle" } });
  const steers: string[] = [];
  const sent: { agent: string; text: string }[] = [];
  fake.paseo.steer = async (line) => void steers.push(line);
  fake.paseo.send = async (agent, text) => void sent.push({ agent, text });
  assert.equal((await runFactoryTick(ctx.root, fake.paseo)).kind, "restarted");
  assert.equal(steers.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(field(ctx.stateFile, "auto_approved"), "plan");
  assert.match(field(ctx.stateFile, "retired_agents") ?? "", /\bp-1\b/);
  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0].labels["loop-step"], "implement");
});
