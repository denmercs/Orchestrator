import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { dispatch } from "./control-actions";
import { loadControlRoomState, saveParallel } from "./control-room-state";
import type { GatePort } from "./gate-actions";
import type { LoopHost } from "../shared/loop-host";
import type { LoopControlPort } from "./loop-control-actions";

const ref = { repo: "/r", initiative: "init", storyId: "V1" };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loop-control-actions-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// A fake loop port that records each call and answers from `reply`; the gate port is never used by these actions.
function setup(reply: { error: string | null; status: string | null }, connected = true) {
  const calls: string[] = [];
  // What the phase calls answer; a test changes it before acting.
  const loopHost = {} as LoopHost;
  const loopReply = { ok: true, error: null as string | null };
  const phase = { error: null as string | null, held: true, wouldStart: ["V1", "V2"], setting: 1 };
  const loop: LoopControlPort = {
    setPauseAfterStep: async (r, on) => {
      calls.push(`pause-after-step:${r.storyId}:${on}`);
      return reply;
    },
    pauseStory: async (r) => {
      calls.push(`pause-story:${r.storyId}`);
      return reply;
    },
    resumeManagerPause: async (r) => {
      calls.push(`resume:${r.storyId}`);
      return reply;
    },
    markDiscovered: async (r) => {
      calls.push(`keep:${r.storyId}`);
      return reply;
    },
    holdStory: async (r) => {
      calls.push(`hold-story:${r.storyId}`);
      return reply;
    },
    holdPhase: async (r) => {
      calls.push(`hold-phase:${r.phase}`);
      return { error: phase.error, held: phase.held };
    },
    releasePhase: async (r) => {
      calls.push(`release-phase:${r.phase}`);
      return { error: phase.error, held: phase.held };
    },
    wouldStart: async (r) => {
      calls.push(`would-start:${r.phase}`);
      return phase.wouldStart;
    },
    wouldStartAll: async (n) => {
      calls.push(`would-start-all:${n}`);
      return phase.wouldStart;
    },
    fill: async () => {
      calls.push("fill");
      return phase.wouldStart;
    },
    stop: async (r) => {
      calls.push(`stop:${r.initiative}`);
      return loopReply;
    },
    start: async (host, r) => {
      calls.push(`start:${r.initiative}:${host === loopHost}`);
      return loopReply;
    },
  };
  const clock = { at: Date.parse("2026-01-01T00:00:00Z") };
  const ctx = { port: {} as GatePort, loop, connected: async () => connected, stateFile: join(dir, "state.json"), parallelSetting: async () => phase.setting, loopHost, activityFile: join(dir, "activity.jsonl"), now: () => new Date(clock.at) };
  return { ctx, calls, phase, clock, loopReply };
}

test("pause-after-step with on true marks the story and reports ok", async () => {
  const { ctx, calls } = setup({ error: null, status: "implementing" });
  const result = await dispatch({ action: "pause-after-step", ...ref, on: true }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.state?.status, "implementing");
  assert.deepEqual(calls, ["pause-after-step:V1:true"]);
});

test("pause-after-step with on false unmarks, and works when not connected (it only writes a file)", async () => {
  const { ctx, calls } = setup({ error: null, status: "implementing" }, false);
  const result = await dispatch({ action: "pause-after-step", ...ref, on: false }, ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["pause-after-step:V1:false"]);
});

test("pause-after-step without on is a bad input and reaches nothing", async () => {
  const { ctx, calls } = setup({ error: null, status: "implementing" });
  const result = await dispatch({ action: "pause-after-step", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /^Bad input/);
  assert.deepEqual(calls, []);
});

test("pause-after-step on a story that isn't running refuses and returns its current state", async () => {
  const { ctx } = setup({ error: "V1 is now done, not running.", status: "done" });
  const result = await dispatch({ action: "pause-after-step", ...ref, on: true }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /not running/);
  assert.deepEqual(result.state, { storyId: "V1", status: "done", blockKind: "" });
});

test("pause-story turns a stuck story into a pause", async () => {
  const { ctx, calls } = setup({ error: null, status: "blocked" });
  const result = await dispatch({ action: "pause-story", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.state?.status, "blocked");
  assert.deepEqual(calls, ["pause-story:V1"]);
});

test("pause-story on a story that isn't stuck refuses and returns its current state", async () => {
  const { ctx } = setup({ error: "V1 is implementing, not stuck.", status: "implementing" });
  const result = await dispatch({ action: "pause-story", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /not stuck/);
  assert.equal(result.state?.status, "implementing");
});

test("resume-manager-pause resumes a paused story", async () => {
  const { ctx, calls } = setup({ error: null, status: "implementing" });
  const result = await dispatch({ action: "resume-manager-pause", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["resume:V1"]);
});

test("resume-manager-pause refuses when not connected and does not call the loop", async () => {
  const { ctx, calls } = setup({ error: null, status: "blocked" }, false);
  const result = await dispatch({ action: "resume-manager-pause", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Not connected/);
  assert.deepEqual(calls, []);
});

test("resume-manager-pause refuses when the story isn't paused and returns its current state", async () => {
  const { ctx } = setup({ error: "V1 is implementing, not paused.", status: "implementing" });
  const result = await dispatch({ action: "resume-manager-pause", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /not paused/);
  assert.equal(result.state?.status, "implementing");
});

test("a loop that throws is a refusal, not a crash", async () => {
  const { ctx } = setup({ error: null, status: null });
  ctx.loop.pauseStory = async () => {
    throw new Error("disk full");
  };
  const result = await dispatch({ action: "pause-story", ...ref }, ctx);
  assert.deepEqual([result.ok, result.error], [false, "disk full"]);
});

const phaseRef = { repo: "/r", initiative: "init", phase: "1-meter" };

test("hold-phase holds the phase and hands back an undo token, even when not connected", async () => {
  const { ctx, calls } = setup({ error: null, status: null }, false);
  const result = await dispatch({ action: "hold-phase", ...phaseRef }, ctx);
  assert.equal(result.ok, true);
  assert.ok(result.undo?.token);
  assert.equal(result.undo?.expiresAt, "2026-01-01T00:00:05.000Z");
  assert.deepEqual(calls, ["hold-phase:1-meter"]);
});

test("hold-phase on a phase that is already held refuses and gives no undo", async () => {
  const { ctx, phase } = setup({ error: null, status: null });
  phase.error = "Phase 1 is already held.";
  const result = await dispatch({ action: "hold-phase", ...phaseRef }, ctx);
  assert.deepEqual([result.ok, result.error, result.undo], [false, "Phase 1 is already held.", null]);
});

test("release-phase without confirmed asks first and lists the stories that would start; nothing is released", async () => {
  const { ctx, calls } = setup({ error: null, status: null });
  const result = await dispatch({ action: "release-phase", ...phaseRef }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "confirm");
  assert.equal(result.confirm?.kind, "release");
  assert.deepEqual(result.confirm?.stories, ["V1", "V2"]);
  assert.deepEqual(calls, ["would-start:1-meter"]);
});

test("release-phase with confirmed goes ahead; if the phase is no longer held it refuses", async () => {
  const { ctx, calls, phase } = setup({ error: null, status: null });
  const done = await dispatch({ action: "release-phase", ...phaseRef, confirmed: true }, ctx);
  assert.equal(done.ok, true);
  // The stories the confirm listed start at once (a fill), not at the next tick.
  assert.deepEqual(calls, ["release-phase:1-meter", "fill"]);

  phase.error = "Phase 1 isn't held.";
  phase.held = false;
  calls.length = 0;
  const refused = await dispatch({ action: "release-phase", ...phaseRef, confirmed: true }, ctx);
  assert.deepEqual([refused.ok, refused.error], [false, "Phase 1 isn't held."]);
  assert.deepEqual(calls, ["release-phase:1-meter"]);
});

test("undo of a hold releases the phase without asking, once, and only within 5 seconds", async () => {
  const { ctx, calls, clock } = setup({ error: null, status: null });
  const held = await dispatch({ action: "hold-phase", ...phaseRef }, ctx);
  const token = held.undo!.token;

  const undone = await dispatch({ action: "undo", token }, ctx);
  assert.equal(undone.ok, true);
  assert.deepEqual(calls, ["hold-phase:1-meter", "release-phase:1-meter"]);

  // One use: the same token again is refused and releases nothing more.
  const again = await dispatch({ action: "undo", token }, ctx);
  assert.equal(again.ok, false);
  assert.match(again.error ?? "", /no longer/);
  assert.equal(calls.length, 2);

  // Expired: a token used after 5 seconds is refused.
  const second = await dispatch({ action: "hold-phase", ...phaseRef }, ctx);
  clock.at += 5_001;
  const late = await dispatch({ action: "undo", token: second.undo!.token }, ctx);
  assert.equal(late.ok, false);
  assert.match(late.error ?? "", /no longer/);
  assert.equal(calls.length, 3);
});

test("undo with an unknown token is refused", async () => {
  const { ctx } = setup({ error: null, status: null });
  const result = await dispatch({ action: "undo", token: "nope" }, ctx);
  assert.deepEqual([result.ok, /no longer/.test(result.error ?? "")], [false, true]);
});

test("keep-story and hold-story write through the loop, work when not connected, and refuse with the story's state", async () => {
  const { ctx, calls } = setup({ error: null, status: "todo" }, false);
  const kept = await dispatch({ action: "keep-story", ...ref }, ctx);
  const held = await dispatch({ action: "hold-story", ...ref }, ctx);
  assert.deepEqual([kept.ok, held.ok], [true, true]);
  assert.deepEqual(calls, ["keep:V1", "hold-story:V1"]);

  const late = setup({ error: "V1 is now implementing, not new.", status: "implementing" });
  const refused = await dispatch({ action: "keep-story", ...ref }, late.ctx);
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.state, { storyId: "V1", status: "implementing", blockKind: "" });
});

// set-parallel: the Paseo setting is 1 unless a test says otherwise; the override lives in the state file.
const overrideOf = () => loadControlRoomState(join(dir, "state.json")).parallel;

test("set-parallel lowering applies at once, starts nothing, and its undo puts the old value back", async () => {
  const { ctx, calls, phase } = setup({ error: null, status: null });
  phase.setting = 3;
  const lowered = await dispatch({ action: "set-parallel", n: 2, from: 3 }, ctx);
  assert.equal(lowered.ok, true);
  assert.equal(overrideOf(), 2);
  assert.ok(lowered.undo);
  assert.deepEqual(calls, []);

  const undone = await dispatch({ action: "undo", token: lowered.undo!.token }, ctx);
  assert.equal(undone.ok, true);
  assert.equal(overrideOf(), null);
});

test("two set-parallel posts with the same from: the second is refused, because the check re-reads the file", async () => {
  const { ctx, phase } = setup({ error: null, status: null });
  phase.setting = 3;
  const [first, second] = await Promise.all([dispatch({ action: "set-parallel", n: 2, from: 3 }, ctx), dispatch({ action: "set-parallel", n: 1, from: 3 }, ctx)]);
  assert.deepEqual([first.ok, second.ok], [true, false]);
  assert.match(second.error ?? "", /now 2/);
  assert.equal(overrideOf(), 2);
});

test("set-parallel raising asks first, listing exactly the stories the new value adds; nothing is saved or started", async () => {
  const { ctx, calls } = setup({ error: null, status: null });
  const asked = await dispatch({ action: "set-parallel", n: 3, from: 1 }, ctx);
  assert.equal(asked.ok, false);
  assert.equal(asked.error, "confirm");
  assert.equal(asked.confirm?.kind, "parallel");
  assert.deepEqual(asked.confirm?.stories, ["V1", "V2"]);
  assert.equal(overrideOf(), null);
  assert.deepEqual(calls, ["would-start-all:3"]);
});

test("set-parallel confirmed saves the override and fills the loop; without Paseo it still saves and the fill waits", async () => {
  const { ctx, calls } = setup({ error: null, status: null });
  const done = await dispatch({ action: "set-parallel", n: 3, from: 1, confirmed: true }, ctx);
  assert.equal(done.ok, true);
  assert.equal(overrideOf(), 3);
  assert.deepEqual(calls, ["fill"]);

  const offline = setup({ error: null, status: null }, false);
  const saved = await dispatch({ action: "set-parallel", n: 4, from: 3, confirmed: true }, offline.ctx);
  assert.equal(saved.ok, true);
  assert.deepEqual(offline.calls, []);
});

test("set-parallel raising goes ahead without asking when autoConfirm.parallel is set", async () => {
  const { ctx, calls } = setup({ error: null, status: null });
  const file = join(dir, "state.json");
  const state = loadControlRoomState(file);
  writeFileSync(file, JSON.stringify({ ...state, autoConfirm: { ...state.autoConfirm, parallel: true } }), "utf8");
  const result = await dispatch({ action: "set-parallel", n: 2, from: 1 }, ctx);
  assert.equal(result.ok, true);
  assert.equal(overrideOf(), 2);
  assert.deepEqual(calls, ["fill"]);
});

test("set-parallel null clears the override: down to the setting applies at once, up to it asks first", async () => {
  const { ctx, calls, phase } = setup({ error: null, status: null });
  const file = join(dir, "state.json");
  saveParallel(file, 3);
  const cleared = await dispatch({ action: "set-parallel", n: null, from: 3 }, ctx);
  assert.equal(cleared.ok, true);
  assert.equal(overrideOf(), null);

  saveParallel(file, 1);
  phase.setting = 2;
  const asked = await dispatch({ action: "set-parallel", n: null, from: 1 }, ctx);
  assert.equal(asked.error, "confirm");
  assert.equal(overrideOf(), 1);
  assert.deepEqual(calls, ["would-start-all:2"]);
});

test("set-parallel refuses when the effective value is no longer the one the person saw, and changes nothing", async () => {
  const { ctx, calls } = setup({ error: null, status: null });
  saveParallel(join(dir, "state.json"), 2);
  const refused = await dispatch({ action: "set-parallel", n: 4, from: 1, confirmed: true }, ctx);
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /now 2/);
  assert.equal(overrideOf(), 2);
  assert.deepEqual(calls, []);
});

const initRef = { repo: "/r", initiative: "init" };

test("pause-loop turns the loop off for the initiative, works when not connected, and returns an undo that resumes it", async () => {
  // Arrange: pausing only writes a file, so Paseo being away doesn't matter
  const { ctx, calls } = setup({ error: null, status: null }, false);

  // Act
  const paused = await dispatch({ action: "pause-loop", ...initRef }, ctx);

  // Assert: stopped, with a token; undoing it while still disconnected is refused, and connected it starts the loop again
  assert.equal(paused.ok, true);
  assert.ok(paused.undo?.token);
  assert.deepEqual(calls, ["stop:init"]);
  const refused = await dispatch({ action: "undo", token: paused.undo!.token }, ctx);
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /^Not connected/);
});

test("undoing pause-loop within the window starts the loop again", async () => {
  const { ctx, calls } = setup({ error: null, status: null });
  const paused = await dispatch({ action: "pause-loop", ...initRef }, ctx);
  const undone = await dispatch({ action: "undo", token: paused.undo!.token }, ctx);
  assert.equal(undone.ok, true);
  assert.deepEqual(calls, ["stop:init", "start:init:true"]);
});

test("pause-loop reports a failed write and gives no undo", async () => {
  const { ctx, loopReply } = setup({ error: null, status: null });
  loopReply.ok = false;
  loopReply.error = "init is not an initiative in /r.";
  const result = await dispatch({ action: "pause-loop", ...initRef }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /not an initiative/);
  assert.equal(result.undo, null);
});

test("resume-loop starts the loop with the Paseo host; not connected refuses and starts nothing", async () => {
  const connected = setup({ error: null, status: null });
  const ok = await dispatch({ action: "resume-loop", ...initRef }, connected.ctx);
  assert.equal(ok.ok, true);
  assert.deepEqual(connected.calls, ["start:init:true"]);

  const away = setup({ error: null, status: null }, false);
  const refused = await dispatch({ action: "resume-loop", ...initRef }, away.ctx);
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /^Not connected/);
  assert.deepEqual(away.calls, []);
});
