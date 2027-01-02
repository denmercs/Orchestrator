import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { readMarker } from "../shared/story-method";
import { sliceDir, writeSliceState } from "./factory-layout";
import { steerManager, type ManagerPaseo } from "./factory-manager";
import { runFactoryTick, type TickPaseo } from "./factory-tick";
import { roots, put, setup, type Known, fakePaseo, field, withStory, sliceLabels, cycles, writeProof, gitWorktree, addSlice, perSlicePaseo } from "./factory-tick-fixtures";

test("two independent spec slices each get their own worktree, then their own seat agent in it", async () => {
  // Arrange: s1 and s2 both runnable, neither has a worktree yet.
  const first = setup("", "on", "spec");
  rmSync(first.worktree, { recursive: true });
  const secondState = addSlice(first.root, "s2", "");
  const { paseo, created, started, slugs } = perSlicePaseo();

  // Act: the first pass hands both specs off.
  const handoff = await runFactoryTick(first.root, paseo);

  // Assert: two worktrees, different slugs and folders, one per slice.
  assert.equal(handoff.kind, "fan-out");
  assert.equal(slugs.length, 2);
  assert.notEqual(slugs[0], slugs[1]);
  const worktrees = [field(first.stateFile, "worktree"), field(secondState, "worktree")];
  assert.notEqual(worktrees[0], worktrees[1]);
  assert.deepEqual(worktrees, slugs.map((slug) => join(first.root, `wt-${slug}`)));
  assert.equal(created.length, 0);

  // Act: the next pass works the build seats.
  const seats = await runFactoryTick(first.root, paseo);

  // Assert: one agent per slice, each in that slice's own workspace.
  assert.equal(seats.kind, "fan-out");
  assert.deepEqual(started.map((agent) => agent.workspace).sort(), [field(first.stateFile, "workspace"), field(secondState, "workspace")].sort());
  assert.deepEqual(started.map((agent) => agent.labels.slice).sort(), ["s1", "s2"]);
  assert.equal(created.length, 0);
});

test("a slice that depends on a reviewed slice with an empty proof.md gets no worktree and no agent, while an independent slice does", async () => {
  // Arrange: s1 is reviewed (`ready: review`) but its proof.md is empty; s2 depends on it; s3 depends on nothing.
  const { root, worktree } = setup("ready: review", "on", "spec");
  rmSync(worktree, { recursive: true });
  const dependentState = addSlice(root, "s2", "depends: s1");
  const freeState = addSlice(root, "s3", "");
  writeFileSync(join(sliceDir(root, "m1", "s1"), "proof.md"), "\n");
  const { paseo, started, slugs } = perSlicePaseo();

  // Act: the handoff pass, then the seat pass.
  const handoff = await runFactoryTick(root, paseo);
  const seat = await runFactoryTick(root, paseo);

  // Assert: only the independent s3 moved; s2 waits on s1's proof.
  assert.deepEqual(handoff, { kind: "advanced", slice: "s3", phase: "build" });
  assert.equal(seat.kind, "restarted");
  assert.deepEqual(slugs, ["s3"]);
  assert.deepEqual(started.map((agent) => agent.labels.slice), ["s3"]);
  assert.equal(started[0].workspace, field(freeState, "workspace"));
  assert.equal(field(dependentState, "worktree"), undefined);
  assert.equal(field(dependentState, "agent"), undefined);
});

test("when the first slice's agent can't be started, the second still gets its agent and the error is recorded on the first", async () => {
  // Arrange: two build slices with worktrees; starting an agent in s1's folder always throws.
  const { root, worktree, stateFile } = setup("", "on", "build");
  const otherTree = join(root, "wt2");
  mkdirSync(otherTree);
  const otherState = addSlice(root, "s2", `worktree: ${otherTree}`, "build");
  const { paseo, created } = perSlicePaseo();
  const started = paseo.agents.create;
  paseo.agents.create = async (request) => {
    if (request.cwd === worktree) throw new Error("no capacity for s1");
    return started(request);
  };

  // Act: the pass resolves; the error is s1's own.
  await runFactoryTick(root, paseo);

  // Assert: s2 was still worked, and s1 recorded the error but no agent.
  assert.equal(field(stateFile, "tick_error"), "no capacity for s1");
  assert.deepEqual(created.map((agent) => agent.cwd), [otherTree]);
  assert.equal(field(otherState, "agent"), "new-1");
  assert.equal(field(stateFile, "agent"), undefined);
});

test("when several slices can't start an agent, each records its own error and the pass resolves", async () => {
  // Arrange: two build slices with worktrees; starting an agent always throws, with a message naming the folder.
  const { root, worktree, stateFile } = setup("", "on", "build");
  const otherTree = join(root, "wt2");
  mkdirSync(otherTree);
  const otherState = addSlice(root, "s2", `worktree: ${otherTree}`, "build");
  const { paseo } = perSlicePaseo();
  paseo.agents.create = async (request) => {
    throw new Error(`no capacity for ${request.cwd}`);
  };

  // Act and assert: no rejection, one recorded error per slice.
  await runFactoryTick(root, paseo);
  assert.equal(field(stateFile, "tick_error"), `no capacity for ${worktree}`);
  assert.equal(field(otherState, "tick_error"), `no capacity for ${otherTree}`);
});

test("a slice that throws on two ticks gets tick_error and one steer, then ready: blocked; neither tick rejects and a sibling slice advances", async () => {
  // Arrange: s1 can't start an agent, with a multi-line message; s2 is an independent spec slice with no worktree yet.
  const { root, worktree, stateFile } = setup("", "on", "build");
  const otherState = addSlice(root, "s2", "");
  const { paseo, steers, started } = steeringPaseo();
  const create = paseo.agents.create;
  paseo.agents.create = async (request) => {
    if (request.cwd === worktree) throw new Error(`no capacity for s1\nstack line that is dropped`);
    return create(request);
  };

  // Act: tick 1.
  await runFactoryTick(root, paseo);

  // Assert: the error is recorded on the slice (first line only), the manager heard once, and the sibling slice moved on.
  assert.equal(field(stateFile, "tick_error"), "no capacity for s1");
  assert.equal(field(stateFile, "ready"), undefined);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /s1/);
  assert.match(steers[0], /no capacity for s1/);
  assert.ok(field(otherState, "worktree"));

  // Act: tick 2, the same error again.
  await runFactoryTick(root, paseo);

  // Assert: the slice is blocked with the error, the manager heard once more, and the sibling slice got its seat.
  assert.equal(field(stateFile, "ready"), "blocked");
  assert.equal(steers.length, 2);
  assert.match(steers[1], /blocked/);
  assert.match(steers[1], /no capacity for s1/);
  assert.deepEqual(started.map((agent) => agent.workspace), [field(otherState, "workspace")]);
});

test("a slice that threw once and then runs clean has tick_error cleared", async () => {
  // Arrange: the first start throws, the second works.
  const { root, stateFile } = setup("", "on", "build");
  const { paseo, steers } = steeringPaseo();
  const create = paseo.agents.create;
  let calls = 0;
  paseo.agents.create = async (request) => {
    if (calls++ === 0) throw new Error("flaky start");
    return create(request);
  };

  // Act and assert: tick 1 records, tick 2 clears.
  await runFactoryTick(root, paseo);
  assert.equal(field(stateFile, "tick_error"), "flaky start");
  await runFactoryTick(root, paseo);
  assert.equal(field(stateFile, "tick_error"), undefined);
  assert.equal(field(stateFile, "ready"), undefined);
  assert.equal(steers.length, 1);
});

// A steer-collecting perSlicePaseo.
function steeringPaseo(known: Parameters<typeof fakePaseo>[0] = {}) {
  const fake = perSlicePaseo(known);
  const steers: string[] = [];
  fake.paseo.steer = async (line) => steers.push(line);
  return { ...fake, steers };
}

test("held slices in two missions steer each mission's manager when set", async () => {
  const root = mkdtempSync(join(tmpdir(), "tick-"));
  roots.push(root);
  put(join(root, ".harness", "factory", "manager.md"), "---\nagent: repo-mgr\n---\n");
  put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), "---\nmanager: mission-a-mgr\n---\n\nM1.\n");
  put(join(root, ".harness", "factory", "missions", "m2", "mission.md"), "M2.\n");
  put(join(sliceDir(root, "m1", "s1"), "state.md"), "---\nphase: build\nrun: on\nready: blocked\n---\n");
  put(join(sliceDir(root, "m1", "s1"), "spec.md"), "Blocked.\n");
  put(join(sliceDir(root, "m1", "s2"), "state.md"), "---\nphase: spec\nrun: on\ndepends: s1\n---\n");
  put(join(sliceDir(root, "m1", "s2"), "spec.md"), "Waits on s1.\n");
  put(join(sliceDir(root, "m2", "s1"), "state.md"), "---\nphase: build\nrun: on\nready: blocked\n---\n");
  put(join(sliceDir(root, "m2", "s1"), "spec.md"), "Blocked.\n");
  put(join(sliceDir(root, "m2", "s2"), "state.md"), "---\nphase: spec\nrun: on\ndepends: s1\n---\n");
  put(join(sliceDir(root, "m2", "s2"), "spec.md"), "Waits on s1.\n");
  const sent: { id: string; text: string }[] = [];
  const managerPaseo: ManagerPaseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { status: "idle" } }),
        send: async (text) => {
          sent.push({ id, text });
        },
      }),
      create: async () => {
        throw new Error("unexpected create");
      },
    },
  };
  const { paseo } = perSlicePaseo();
  paseo.steer = (line, mission) => steerManager(root, line, managerPaseo, mission);

  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);

  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((item) => item.id).sort(), ["mission-a-mgr", "repo-mgr"]);
  for (const item of sent) assert.match(item.text, /can't start: blocked dependency s1/);
});

test("a run: on slice whose dependency is blocked steers the manager once over two passes and does not start", async () => {
  // Arrange: s1 is blocked; s2 depends on it.
  const { root } = setup("ready: blocked", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers, created, slugs } = steeringPaseo();

  // Act: two passes.
  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);

  // Assert: one steer naming s2 and its cause, recorded in state.md; s2 got no worktree and no agent.
  assert.deepEqual(steers, ["Slice s2 can't start: blocked dependency s1."]);
  assert.equal(field(dependentState, "held"), "blocked dependency s1");
  assert.deepEqual(slugs, []);
  assert.equal(created.length, 0);
});

for (const [name, other] of [
  ["an unknown id", ""],
  ["a slice of another mission", "elsewhere"],
] as const) {
  test(`a run: on slice that depends on ${name} steers the manager once and does not start`, async () => {
    // Arrange: s1 depends on an id that is no slice of m1.
    const { root, worktree, stateFile } = setup(`depends: ${other || "ghost"}`, "on", "spec");
    rmSync(worktree, { recursive: true });
    if (other) {
      put(join(root, ".harness", "factory", "missions", "m2", "mission.md"), "Outcome: elsewhere.\n");
      put(join(sliceDir(root, "m2", other), "state.md"), "---\nphase: spec\n---\n");
    }
    const { paseo, steers, slugs } = steeringPaseo();

    // Act: two passes.
    await runFactoryTick(root, paseo);
    await runFactoryTick(root, paseo);

    // Assert: one steer naming the unknown dependency; s1 never got a worktree.
    assert.deepEqual(steers, [`Slice s1 can't start: unknown dependency ${other || "ghost"}.`]);
    assert.equal(field(stateFile, "held"), `unknown dependency ${other || "ghost"}`);
    assert.deepEqual(slugs, []);
  });
}

test("slices that depend on each other steer the manager once each over two passes and none starts", async () => {
  // Arrange: s1 depends on s2 and s2 on s1.
  const { root, stateFile } = setup("depends: s2", "on", "spec");
  const secondState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers, created } = steeringPaseo();

  // Act: two passes.
  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);

  // Assert: one steer per slice naming the loop, recorded in state.md; nothing started.
  assert.deepEqual(steers, ["Slice s1 can't start: dependency loop s1 -> s2 -> s1.", "Slice s2 can't start: dependency loop s2 -> s1 -> s2."]);
  assert.equal(field(stateFile, "held"), "dependency loop s1 -> s2 -> s1");
  assert.equal(field(secondState, "held"), "dependency loop s2 -> s1 -> s2");
  assert.equal(created.length, 0);
});

test("a run: on slice that depends on an idle slice steers the manager once and does not start", async () => {
  // Arrange: s1 is idle (run off) and not done; s2 depends on it.
  const { root } = setup("", "off", "spec");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers, created } = steeringPaseo();

  // Act: two passes.
  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);

  // Assert: one steer naming the idle dependency; s2 started nothing.
  assert.deepEqual(steers, ["Slice s2 can't start: idle dependency s1."]);
  assert.equal(field(dependentState, "held"), "idle dependency s1");
  assert.equal(created.length, 0);
});

test("a slice waiting on a dependency still in progress does not steer", async () => {
  // Arrange: s1 is in build with a live agent; s2 depends on it.
  const { root } = setup("agent: a1", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers } = steeringPaseo({ a1: { status: "running" } });

  // Act
  const result = await runFactoryTick(root, paseo);

  // Assert: s1 is worked, s2 waits in silence.
  assert.deepEqual(result, { kind: "alive", slice: "s1", agent: "a1" });
  assert.deepEqual(steers, []);
  assert.equal(field(dependentState, "held"), undefined);
});

test("the held note clears when its cause goes away, and a later cause steers again", async () => {
  // Arrange: s1 is blocked with a live agent; s2 depends on it.
  const { root } = setup("agent: a1\nready: blocked", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers } = steeringPaseo({ a1: { status: "running" } });

  // Act: blocked, then the manager unblocks s1, then s1 blocks again.
  await runFactoryTick(root, paseo);
  writeSliceState(root, "m1", "s1", { ready: null });
  await runFactoryTick(root, paseo);
  const cleared = field(dependentState, "held");
  writeSliceState(root, "m1", "s1", { ready: "blocked" });
  await runFactoryTick(root, paseo);

  // Assert: the note cleared in between, and each blocked spell steered once.
  assert.equal(cleared, undefined);
  assert.deepEqual(steers, ["Slice s2 can't start: blocked dependency s1.", "Slice s2 can't start: blocked dependency s1."]);
  assert.equal(field(dependentState, "held"), "blocked dependency s1");
});

test("a held note the manager never received is not saved, and the next pass with a manager steers once and saves it", async () => {
  // Arrange: s1 is blocked; s2 depends on it; no manager yet, so steer resolves false.
  const { root } = setup("ready: blocked", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers } = steeringPaseo();
  paseo.steer = async () => false;

  // Act: a pass with no manager, then the manager appears and two more passes run.
  await runFactoryTick(root, paseo);
  const unsent = field(dependentState, "held");
  paseo.steer = async (line) => steers.push(line);
  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);

  // Assert: nothing saved until a steer was delivered, then one steer and the note.
  assert.equal(unsent, undefined);
  assert.deepEqual(steers, ["Slice s2 can't start: blocked dependency s1."]);
  assert.equal(field(dependentState, "held"), "blocked dependency s1");
});

test("with no steer port a held slice saves no note", async () => {
  // Arrange: s1 is blocked; s2 depends on it; the ports have no steer.
  const { root } = setup("ready: blocked", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo } = steeringPaseo();
  delete paseo.steer;

  // Act
  await runFactoryTick(root, paseo);

  // Assert
  assert.equal(field(dependentState, "held"), undefined);
});

test("a steer that throws leaves the held note unsaved, does not stop other slices, and the next pass retries", async () => {
  // Arrange: s1 is blocked; s2 depends on it; s3 is runnable; the first steer throws.
  const { root } = setup("ready: blocked", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  addSlice(root, "s3", "");
  const { paseo, steers, slugs } = steeringPaseo();
  paseo.steer = async () => {
    throw new Error("manager unreachable");
  };

  // Act: a pass whose steer throws, then a pass whose steer is delivered.
  await runFactoryTick(root, paseo);
  const unsent = field(dependentState, "held");
  const ranOthers = slugs.length;
  paseo.steer = async (line) => steers.push(line);
  await runFactoryTick(root, paseo);

  // Assert: the throw saved nothing and s3 still ran; the retry steered once and saved the note.
  assert.equal(unsent, undefined);
  assert.ok(ranOthers > 0);
  assert.deepEqual(steers, ["Slice s2 can't start: blocked dependency s1."]);
  assert.equal(field(dependentState, "held"), "blocked dependency s1");
});

// A ship slice waiting on its merge: green CI left it at `ready: ci` with its PR open. `extra` adds to its state.md and `story` to its story.

test("A: a build slice with another slice's idle agent id gets a fresh builder", async () => {
  const ctx = setup("agent: scout-1\nphase: build");
  const { paseo, created } = fakePaseo({
    "scout-1": {
      status: "idle",
      attentionReason: "finished",
      labels: { kind: "factory-seat", seat: "builder", "factory-slice": "scout-1", "factory-mission": "m1" },
    },
  });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created[0].labels.slice, "s1");
});

test("B: build-done in proof commits, syncs the story and moves to test when the loop marker is missing", async () => {
  const ctx = setup("agent: b-1\nseat: builder");
  withStory(ctx, "step: plan\nround: 1\nagent: b-1\nstatus: planning", "plan-running", cycles(true));
  writeProof(ctx.root, "build-done");
  writeFileSync(join(ctx.worktree, "widget.ts"), "export const w = 1;\n");
  const { paseo, commits, created } = fakePaseo({
    "b-1": { status: "idle", attentionReason: "finished", labels: { kind: "factory-seat", seat: "builder", "factory-slice": "s1", "factory-mission": "m1" } },
  });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(commits.length, 1);
  assert.equal(field(ctx.stateFile, "phase"), "test");
  assert.equal(field(field(ctx.stateFile, "story")!, "step"), "implement");
  assert.equal(created.length, 0);
});

test("D: a long idle seat is recovered and named in the digest", async () => {
  const now = new Date("2026-11-15T12:00:00.000Z").getTime();
  const idleSince = new Date(now - 11 * 60_000).toISOString();
  const { root, stateFile } = setup(`agent: b-1\nidle_since: ${idleSince}`);
  const { paseo, created } = fakePaseo({ "b-1": { status: "idle" } });
  paseo.now = () => now;
  const sent: string[] = [];
  paseo.send = async (_id, text) => {
    sent.push(text);
  };
  assert.equal((await runFactoryTick(root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.match(field(stateFile, "stall")!, /idle 10\+ minutes/);
  assert.match(readFileSync(join(root, ".harness", "factory", "digest.md"), "utf8"), /idle 10\+ minutes/);
});

describe("infra retries (infra_retry: on)", () => {
  const CANCEL = "http/2 stream closed with error code CANCEL";
  const T = Date.parse("2026-12-07T12:00:00Z");
  const optIn = (root: string, extra = "") =>
    put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), `---\nround_cap: 3\ninfra_retry: on\n${extra}---\nOutcome: one slice lands.\n`);
  const withSend = (paseo: TickPaseo, at = T, fail = false) => {
    const sent: { id: string; text: string }[] = [];
    paseo.send = async (id, text) => {
      if (fail) throw new Error("closed");
      sent.push({ id, text });
    };
    paseo.now = () => at;
    return sent;
  };
  const fields = (file: string) => readFileSync(file, "utf8");

  test("a seat that died on a CANCEL is sent continue, with no new seat, attempt or restart", async () => {
    const { root, stateFile } = setup("agent: dead-1\nattempt: 3");
    optIn(root);
    const { paseo, created } = fakePaseo({ "dead-1": { status: "error", lastError: CANCEL } });
    const sent = withSend(paseo);
    assert.deepEqual(await runFactoryTick(root, paseo), { kind: "alive", slice: "s1", agent: "dead-1" });
    assert.equal(created.length, 0);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Continue from \.harness\/state\.md/);
    const state = fields(stateFile);
    assert.match(state, /attempt: 3/);
    assert.match(state, /infra_retries: 1/);
    assert.match(state, /infra_sent: dead-1/);
    assert.match(state, /infra_last: http\/2 stream closed/);
    assert.doesNotMatch(state, /respawns:/);
  });

  test("a seat still errored after its continue is replaced past the backoff, spending no attempt or restart", async () => {
    const { root, stateFile } = setup("agent: dead-1\nattempt: 3\ninfra_key: build:0\ninfra_retries: 1\ninfra_sent: dead-1\ninfra_retry_after: 2026-12-07T12:01:00.000Z");
    optIn(root);
    const early = fakePaseo({ "dead-1": { status: "error", lastError: CANCEL } });
    withSend(early.paseo, T);
    const waiting = await runFactoryTick(root, early.paseo);
    assert.equal(waiting.kind, "waiting");
    assert.equal(early.created.length, 0);

    const { paseo, created } = fakePaseo({ "dead-1": { status: "error", lastError: CANCEL } });
    const sent = withSend(paseo, T + 61_000);
    assert.deepEqual(await runFactoryTick(root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(sent.length, 0);
    assert.equal(created.length, 1);
    const state = fields(stateFile);
    assert.match(state, /attempt: 3/);
    assert.match(state, /infra_retries: 2/);
    assert.doesNotMatch(state, /respawns:/);
  });

  test("a continue that won't send starts a new seat at once, as an infra retry", async () => {
    const { root, stateFile } = setup("agent: dead-1\nattempt: 2");
    optIn(root);
    const { paseo, created } = fakePaseo({ "dead-1": { status: "error", lastError: "API Error: 529 overloaded" } });
    withSend(paseo, T, true);
    assert.deepEqual(await runFactoryTick(root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(created.length, 1);
    assert.match(fields(stateFile), /attempt: 2/);
  });

  test("over the infra cap the slice holds as an outage, not stuck, and is released after the wait", async () => {
    const { root, stateFile } = setup("agent: dead-1\nattempt: 2\ninfra_key: build:0\ninfra_retries: 2\ninfra_sent: dead-1");
    optIn(root, "infra_retry_cap: 2\n");
    const lines: string[] = [];
    const { paseo, created } = fakePaseo({ "dead-1": { status: "error", lastError: "503 Service Unavailable" } });
    withSend(paseo);
    paseo.steer = async (line) => void lines.push(line);
    const held = await runFactoryTick(root, paseo);
    assert.equal(held.kind, "waiting");
    assert.equal(created.length, 0);
    assert.match(fields(stateFile), /hold: infra/);
    assert.doesNotMatch(fields(stateFile), /hold: stuck/);
    assert.match(lines.join("\n"), /provider outage, not a stuck slice/);

    const still = fakePaseo({ "dead-1": { status: "error", lastError: "503" } });
    withSend(still.paseo, T + 10 * 60_000);
    assert.match(String((await runFactoryTick(root, still.paseo) as { why?: string }).why), /provider outage/);

    const later = fakePaseo({ "dead-1": { status: "error", lastError: "503" } });
    withSend(later.paseo, T + 31 * 60_000);
    assert.deepEqual(await runFactoryTick(root, later.paseo), { kind: "alive", slice: "s1", agent: "dead-1" });
    const state = fields(stateFile);
    assert.doesNotMatch(state, /hold: infra/);
    assert.match(state, /infra_retries: 1/);
  });

  test("a real failure, or a mission that hasn't opted in, restarts the seat as before", async () => {
    const real = setup("agent: dead-1\nattempt: 1");
    optIn(real.root);
    const a = fakePaseo({ "dead-1": { status: "error", lastError: "TypeError: x is not a function" } });
    const sentA = withSend(a.paseo);
    assert.deepEqual(await runFactoryTick(real.root, a.paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(sentA.length, 0);
    assert.match(fields(real.stateFile), /attempt: 2/);
    assert.match(fields(real.stateFile), /respawns: 1/);

    const off = setup("agent: dead-1\nattempt: 1");
    const b = fakePaseo({ "dead-1": { status: "error", lastError: CANCEL } });
    const sentB = withSend(b.paseo);
    assert.deepEqual(await runFactoryTick(off.root, b.paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(sentB.length, 0);
    assert.match(fields(off.stateFile), /attempt: 2/);
  });
});

test("an Implement step whose session died on a CANCEL is continued, then relaunched without spending an attempt (infra_retry: on)", async () => {
  const ctx = setup("agent: i-1\nattempt: 4");
  put(join(ctx.root, ".harness", "factory", "missions", "m1", "mission.md"), "---\nround_cap: 3\ninfra_retry: on\n---\nOutcome: one slice lands.\n");
  withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
  const T = Date.parse("2026-12-07T12:00:00Z");
  const CANCEL = "http/2 stream closed with error code CANCEL";
  const first = fakePaseo({ "i-1": { status: "error", lastError: CANCEL } });
  const sent: string[] = [];
  first.paseo.send = async (_id, text) => void sent.push(text);
  first.paseo.now = () => T;
  assert.deepEqual(await runFactoryTick(ctx.root, first.paseo), { kind: "alive", slice: "s1", agent: "i-1" });
  assert.equal(first.created.length, 0);
  assert.equal(sent.length, 1);

  const second = fakePaseo({ "i-1": { status: "error", lastError: CANCEL } });
  second.paseo.send = async () => undefined;
  second.paseo.now = () => T + 2 * 60_000;
  assert.deepEqual(await runFactoryTick(ctx.root, second.paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.deepEqual(second.created[0].labels, sliceLabels("implement", "1"));
  assert.equal(field(ctx.stateFile, "attempt"), "4");
  assert.equal(field(ctx.stateFile, "infra_retries"), "2");
  assert.doesNotMatch(readFileSync(ctx.stateFile, "utf8"), /respawns:/);
});

describe("worktree evidence before a build seat is replaced (evidence_check: on)", () => {
  const SPECS = "npx playwright test e2e/story.spec.ts";
  const optIn = (root: string) =>
    put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), `---\nround_cap: 3\nevidence_check: on\nevidence_cmd: ${SPECS}\n---\nOutcome: one slice lands.\n`);
  // A worktree on a base commit (origin/main) with `work` commits over it.
  const repoWith = (worktree: string, work = 1) => {
    const repo = gitWorktree(worktree);
    repo.commit("base");
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: worktree });
    let head = "";
    for (let i = 0; i < work; i++) head = repo.commit(`work ${i + 1}`);
    return head;
  };
  // The background run, done at once with `ok`; `runs` counts the commands it was given.
  const evidencePorts = (ok: boolean) => {
    const runs: string[] = [];
    return {
      runs,
      ports: {
        run: (job: { command: string; head: string; result: string }) => {
          runs.push(job.command);
          mkdirSync(join(job.result, ".."), { recursive: true });
          writeFileSync(job.result, JSON.stringify({ head: job.head, command: job.command, status: "done", ok, tail: ok ? "2 passed" : "1 failed" }));
          return 4242;
        },
        alive: () => false,
      },
    };
  };
  const tick = async (root: string, known: Known, ok: boolean) => {
    const made = fakePaseo(known);
    const ev = evidencePorts(ok);
    made.paseo.evidence = ev.ports;
    made.paseo.buildGate = async () => [];
    return { ...made, runs: ev.runs, result: await runFactoryTick(root, made.paseo) };
  };

  test("replay of a seat that died after committing: the worktree proves the build, so it goes to test with no new seat", async () => {
    const ctx = setup("agent: i-1\nattempt: 4");
    optIn(ctx.root);
    const story = withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
    const head = repoWith(ctx.worktree, 3);
    const dead = { "i-1": { status: "error", lastError: "http/2 stream closed with error code CANCEL" } };

    const first = await tick(ctx.root, dead, true);
    assert.equal(first.result.kind, "waiting");
    assert.match(String((first.result as { why: string }).why), /checking the worktree/);
    assert.deepEqual(first.runs, [SPECS]);
    assert.equal(first.created.length, 0);

    const second = await tick(ctx.root, dead, true);
    assert.deepEqual(second.result, { kind: "advanced", slice: "s1", phase: "test" });
    assert.equal(second.runs.length, 0);
    assert.equal(second.created.length, 0);
    assert.equal(field(ctx.stateFile, "phase"), "test");
    assert.equal(field(ctx.stateFile, "attempt"), "4");
    assert.equal(field(ctx.stateFile, "head"), head);
    assert.doesNotMatch(readFileSync(ctx.stateFile, "utf8"), /respawns:|hold:/);
    assert.match(readFileSync(join(sliceDir(ctx.root, "m1", "s1"), "proof.md"), "utf8"), /build-done \(from evidence: [0-9a-f]{7}, 3 commits ahead/);
    assert.equal(readMarker(readFileSync(join(ctx.worktree, ".harness", "state.md"), "utf8")).marker, "implement-done");
    assert.ok(!field(story, "agent"));
  });

  test("a builder seat with no story is finished from evidence too", async () => {
    const ctx = setup("agent: dead-1\nattempt: 1");
    optIn(ctx.root);
    repoWith(ctx.worktree);
    const dead = { "dead-1": { status: "error" } };
    await tick(ctx.root, dead, true);
    const second = await tick(ctx.root, dead, true);
    assert.deepEqual(second.result, { kind: "advanced", slice: "s1", phase: "test" });
    assert.equal(second.created.length, 0);
  });

  test("failing specs, no commits, a dirty tree or no opt-in replace the seat as before, and a failed head never reruns", async () => {
    const failing = setup("agent: dead-1\nattempt: 1");
    optIn(failing.root);
    repoWith(failing.worktree);
    const dead = () => ({ "dead-1": { status: "error" } });
    await tick(failing.root, dead(), false);
    const after = await tick(failing.root, dead(), false);
    assert.deepEqual(after.result, { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(after.runs.length, 0);
    assert.equal(field(failing.stateFile, "attempt"), "2");

    const empty = setup("agent: dead-1\nattempt: 1");
    optIn(empty.root);
    repoWith(empty.worktree, 0);
    const none = await tick(empty.root, dead(), true);
    assert.equal(none.result.kind, "restarted");
    assert.equal(none.runs.length, 0);

    const dirty = setup("agent: dead-1\nattempt: 1");
    optIn(dirty.root);
    repoWith(dirty.worktree);
    writeFileSync(join(dirty.worktree, "half-done.ts"), "export {};\n");
    const unclean = await tick(dirty.root, dead(), true);
    assert.equal(unclean.result.kind, "restarted");
    assert.equal(unclean.runs.length, 0);

    const off = setup("agent: dead-1\nattempt: 1");
    repoWith(off.worktree);
    const plain = await tick(off.root, dead(), true);
    assert.equal(plain.result.kind, "restarted");
    assert.equal(plain.runs.length, 0);
  });
});

describe("follow-up acceptance checked at the base head before any seat (followup_check: on)", () => {
  const ACCEPT = "npm test -- widget";
  const optIn = (root: string, on = true) =>
    put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), `---\n${on ? "followup_check: on\n" : ""}---\nOutcome: one slice lands.\n`);
  const spec = (root: string, accept = true) =>
    put(join(sliceDir(root, "m1", "s1"), "spec.md"), `${accept ? `---\naccept_cmd: ${ACCEPT}\n---\n` : ""}Finish the widget.\n`);
  // The slice repo (the factory root) with a base commit at origin/main.
  const baseRepo = (root: string) => {
    const repo = gitWorktree(root);
    const head = repo.commit("parent merged");
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root });
    return head;
  };
  const followUp = (accept = true, on = true) => {
    const ctx = setup("follow_up_of: s0", "on", "spec");
    optIn(ctx.root, on);
    spec(ctx.root, accept);
    return { ...ctx, head: baseRepo(ctx.root) };
  };
  // The background run, done at once with `ok`; `jobs` holds what it was given.
  const tick = async (root: string, ok: boolean) => {
    const made = fakePaseo();
    const jobs: { command: string; repo: string; head: string }[] = [];
    const lines: string[] = [];
    made.paseo.steer = async (line) => {
      lines.push(line);
    };
    made.paseo.followupCheck = {
      run: (job) => {
        jobs.push(job);
        mkdirSync(join(job.result, ".."), { recursive: true });
        writeFileSync(job.result, JSON.stringify({ head: job.head, command: job.command, status: "done", ok, tail: ok ? "1 passed" : "1 failed" }));
        return 4242;
      },
      alive: () => false,
    };
    return { ...made, jobs, lines, result: await runFactoryTick(root, made.paseo) };
  };

  test("a follow-up whose acceptance passes at main is closed already-met with no seat and no workspace", async () => {
    const ctx = followUp();
    const first = await tick(ctx.root, true);
    assert.equal(first.result.kind, "waiting");
    assert.match(String((first.result as { why: string }).why), /checking its acceptance/);
    assert.equal(first.jobs.length, 1);
    assert.equal(first.jobs[0].command, ACCEPT);
    assert.equal(first.jobs[0].head, ctx.head);
    assert.equal(realpathSync(first.jobs[0].repo), realpathSync(ctx.root));
    assert.equal(field(ctx.stateFile, "phase"), "spec");

    const second = await tick(ctx.root, true);
    assert.deepEqual(second.result, { kind: "advanced", slice: "s1", phase: "done" });
    assert.equal(second.jobs.length, 0);
    assert.equal(second.created.length, 0);
    assert.equal(second.worktrees.length, 0);
    assert.equal(field(ctx.stateFile, "phase"), "done");
    assert.equal(field(ctx.stateFile, "verdict"), "already-met");
    assert.equal(field(ctx.stateFile, "proven_head"), ctx.head);
    assert.equal(field(ctx.stateFile, "run"), "off");
    assert.equal(field(ctx.stateFile, "ready"), "ci");
    assert.equal(second.lines.length, 1);
    assert.match(second.lines[0], /s1 closed already-met/);

    const third = await tick(ctx.root, true);
    assert.equal(third.created.length, 0);
    assert.equal(third.jobs.length, 0);
  });

  test("a failing check starts the follow-up as today", async () => {
    const ctx = followUp();
    await tick(ctx.root, false);
    const second = await tick(ctx.root, false);
    assert.deepEqual(second.result, { kind: "advanced", slice: "s1", phase: "build" });
    assert.equal(second.jobs.length, 0);
    assert.equal(field(ctx.stateFile, "phase"), "build");
    assert.notEqual(field(ctx.stateFile, "verdict"), "already-met");
  });

  test("a follow-up with no accept_cmd starts as today and notes it was not checkable", async () => {
    const ctx = followUp(false);
    const first = await tick(ctx.root, true);
    assert.deepEqual(first.result, { kind: "advanced", slice: "s1", phase: "build" });
    assert.equal(first.jobs.length, 0);
    assert.match(String(field(ctx.stateFile, "followup_check")), /not checkable/);
  });

  test("with the flag off a follow-up starts as today and nothing runs", async () => {
    const ctx = followUp(true, false);
    const first = await tick(ctx.root, true);
    assert.deepEqual(first.result, { kind: "advanced", slice: "s1", phase: "build" });
    assert.equal(first.jobs.length, 0);
    assert.equal(field(ctx.stateFile, "followup_check"), undefined);
  });
});
