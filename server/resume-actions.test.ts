import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { dispatch } from "./control-actions";
import type { StuckSignal } from "../shared/stuck";
import type { AgentSession, GatePort, GateStory, StoryRef } from "./gate-actions";
import type { LoopControlPort } from "./loop-control-actions";

const ref = { repo: "/r", initiative: "init", storyId: "V8" };

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "resume-actions-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const stuck: GateStory = {
  status: "blocked",
  agent: "a1",
  waitingOn: null,
  blockKind: "stuck",
  stuckSignal: "fail-tests",
};

// A fake GatePort over one story; every call is recorded so a test can say what ran.
function setup(story: GateStory | null, session: AgentSession = "open", connected = true) {
  const calls: string[] = [];
  const fake = {
    story: async () => story,
    session: async () => session,
    send: async (id: string, text: string) => void calls.push(`send:${id}:${text}`),
    resumeStuck: async () => {
      calls.push("resumeStuck");
      return { error: null, signal: story?.stuckSignal ?? null };
    },
    retryStep: async (_r: StoryRef, options?: { stuckAck?: StuckSignal | null; stuckOnly?: boolean; paused?: boolean }) => {
      calls.push(`retryStep:${JSON.stringify(options)}`);
      return { ok: true, error: null, agentId: "a2" };
    },
  } satisfies Partial<GatePort>;
  const port = fake as Partial<GatePort> as GatePort;
  const ctx = { port, loop: {} as LoopControlPort, connected: async () => connected, activityFile: join(dir, "activity.jsonl") };
  return { ctx, calls };
}

test("resume-stuck on an open session resumes the story and tells the agent it was normal test iteration", async () => {
  const { ctx, calls } = setup(stuck);
  const result = await dispatch({ action: "resume-stuck", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.equal(result.agentId, "a1");
  assert.equal(calls[0], "resumeStuck");
  assert.equal(calls.length, 2);
  assert.match(calls[1], /^send:a1:The stuck check fired on normal test iteration \(.+\), not a real block\. Carry on from `\.harness\/state\.md` and write the step's marker when you finish\.$/);
});

test("resume-stuck on an ended session starts a fresh step that carries the acknowledged signal", async () => {
  const { ctx, calls } = setup(stuck, "ended");
  const result = await dispatch({ action: "resume-stuck", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.agentId, "a2");
  assert.deepEqual(calls, [`retryStep:${JSON.stringify({ stuckOnly: true })}`]);
});

test("resume-stuck refuses a story that is no longer blocked, saying what it is now", async () => {
  const { ctx, calls } = setup({ status: "implementing", agent: "a1", waitingOn: null });
  const result = await dispatch({ action: "resume-stuck", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V8 is now implementing, not blocked.");
  assert.deepEqual(result.state, { storyId: "V8", status: "implementing", blockKind: "" });
  assert.deepEqual(calls, []);
});

test("resume-stuck refuses a block that is not stuck", async () => {
  const { ctx, calls } = setup({ status: "blocked", agent: "a1", waitingOn: null, blockKind: "step" });
  const result = await dispatch({ action: "resume-stuck", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /step/);
  assert.match(result.error ?? "", /not stuck/);
  assert.deepEqual(result.state, { storyId: "V8", status: "blocked", blockKind: "step" });
  assert.deepEqual(calls, []);
});

const HOLD_CONFIRM = { kind: "hold", message: "This overrides the hold window for this story only.", stories: [] };
const past = new Date(Date.now() - 60_000).toISOString();
const future = new Date(Date.now() + 3_600_000).toISOString();
const paused = { status: "implementing", agent: "a1", waitingOn: null, pausedUntil: past } as GateStory;

// A fake port for resume-paused: clearPause and a "running" probe are recorded too.
function setupPaused(story: GateStory | null, session: AgentSession = "open", options: { running?: boolean; connected?: boolean; hold?: boolean } = {}) {
  const { ctx, calls } = setup(story, session, options.connected ?? true);
  Object.assign(ctx.port, {
    clearPause: async () => {
      calls.push("clearPause");
      return { error: null };
    },
    running: async () => options.running ?? false,
  });
  return { ctx: { ...ctx, holdWindow: options.hold ?? false }, calls };
}

test("resume-paused on an open session clears the pause and tells the agent to carry on", async () => {
  const { ctx, calls } = setupPaused(paused);
  const result = await dispatch({ action: "resume-paused", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.equal(result.confirm, null);
  assert.equal(result.agentId, "a1");
  assert.equal(calls[0], "clearPause");
  assert.equal(calls.length, 2);
  assert.match(calls[1], /^send:a1:The usage limit has reset\. Carry on from `\.harness\/state\.md`/);
});

test("resume-paused on an ended session starts a fresh step", async () => {
  const { ctx, calls } = setupPaused(paused, "ended");
  const result = await dispatch({ action: "resume-paused", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.agentId, "a2");
  assert.deepEqual(calls, [`retryStep:${JSON.stringify({ paused: true })}`]);
});

test("resume-paused on a story that never started only clears the pause, and works without Paseo", async () => {
  const { ctx, calls } = setupPaused({ status: "todo", agent: null, waitingOn: null, pausedUntil: past }, null, { connected: false });
  const result = await dispatch({ action: "resume-paused", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.deepEqual(calls, ["clearPause"]);
});

test("resume-paused before the reset refuses and changes nothing", async () => {
  const { ctx, calls } = setupPaused({ ...paused, pausedUntil: future });
  const result = await dispatch({ action: "resume-paused", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V8 is implementing, and its usage pause hasn't reset yet.");
  assert.deepEqual(result.state, { storyId: "V8", status: "implementing", blockKind: "" });
  assert.deepEqual(calls, []);
});

test("resume-paused on a story that is not paused refuses", async () => {
  const { ctx, calls } = setupPaused({ ...paused, pausedUntil: null });
  const result = await dispatch({ action: "resume-paused", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V8 is implementing and isn't paused.");
  assert.deepEqual(calls, []);
});

test("resume-paused while the agent's session is running a turn refuses", async () => {
  const { ctx, calls } = setupPaused(paused, "open", { running: true });
  const result = await dispatch({ action: "resume-paused", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V8 is implementing and its agent is running a turn.");
  assert.deepEqual(calls, []);
});

test("resume-paused when Paseo is not connected refuses a story that needs a message", async () => {
  const { ctx, calls } = setupPaused(paused, "open", { connected: false });
  const result = await dispatch({ action: "resume-paused", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "Not connected — open the Control Room from Paseo");
  assert.deepEqual(calls, []);
});

test("resume-paused inside the hold window asks to confirm, and proceeds once confirmed", async () => {
  const asked = setupPaused(paused, "open", { hold: true });
  const first = await dispatch({ action: "resume-paused", ...ref }, asked.ctx);
  assert.equal(first.ok, false);
  assert.equal(first.error, "confirm");
  assert.deepEqual(first.confirm, HOLD_CONFIRM);
  assert.deepEqual(asked.calls, []);

  const sure = setupPaused(paused, "open", { hold: true });
  const second = await dispatch({ action: "resume-paused", ...ref, confirmed: true }, sure.ctx);
  assert.equal(second.ok, true);
  assert.equal(second.confirm, null);
  assert.equal(sure.calls[0], "clearPause");
});

test("resume-stuck when Paseo is not connected refuses and changes nothing", async () => {
  const { ctx, calls } = setup(stuck, "open", false);
  const result = await dispatch({ action: "resume-stuck", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "Not connected — open the Control Room from Paseo");
  assert.deepEqual(result.state, { storyId: "V8", status: "blocked", blockKind: "stuck" });
  assert.deepEqual(calls, []);
});

test("resume-paused refuses a story the loop has since blocked or merged, even with the reset passed", async () => {
  for (const status of ["blocked", "merged"]) {
    const { ctx, calls } = setupPaused({ ...paused, status }, "ended");
    const result = await dispatch({ action: "resume-paused", ...ref }, ctx);
    assert.equal(result.ok, false);
    assert.equal(result.error, `V8 is now ${status}, not paused.`);
    assert.deepEqual(calls, []);
  }
});

test("resume-paused says so when the story changed under it and the pause can't be cleared", async () => {
  const { ctx, calls } = setupPaused(paused);
  Object.assign(ctx.port, { clearPause: async () => ({ error: "V8's usage pause hasn't reset yet." }) });
  const result = await dispatch({ action: "resume-paused", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V8's usage pause hasn't reset yet.");
  assert.deepEqual(calls, []);
});

test("resume-paused reports a resumed story whose session didn't get the message", async () => {
  const { ctx } = setupPaused(paused);
  Object.assign(ctx.port, { send: async () => { throw new Error("socket closed"); } });
  const result = await dispatch({ action: "resume-paused", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V8 is resumed, but its session didn't get the message: socket closed");
  assert.equal(result.agentId, "a1");
});

test("resume-stuck says so when the block changed under it and the story can't be resumed", async () => {
  const { ctx, calls } = setup(stuck);
  Object.assign(ctx.port, { resumeStuck: async () => ({ error: "V8 is now implementing, not blocked.", signal: null }) });
  const result = await dispatch({ action: "resume-stuck", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V8 is now implementing, not blocked.");
  assert.deepEqual(calls, []);
});

test("resume-stuck reports a resumed story whose session didn't get the message", async () => {
  const { ctx } = setup(stuck);
  Object.assign(ctx.port, { send: async () => { throw new Error("socket closed"); } });
  const result = await dispatch({ action: "resume-stuck", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V8 is resumed, but its session didn't get the message: socket closed");
});
