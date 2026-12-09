import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { boardKey } from "../shared/gates";
import { dispatch } from "./control-actions";
import type { GatePort, GateStory } from "./gate-actions";
import type { LoopControlPort } from "./loop-control-actions";

const BOARD = boardKey({ repo: "/r", initiative: "init" });
const ref = { repo: "/r", initiative: "init", storyId: "V1" };

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "control-actions-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// A fake GatePort over one story; every call is recorded so a test can say what ran.
function setup(story: GateStory | null, connected = true) {
  const calls: string[] = [];
  const boards: string[] = [];
  const port = {
    story: async (r: { board: string }) => {
      boards.push(r.board);
      return story;
    },
    session: async () => "open",
    send: async (_id: string, text: string) => void calls.push(`send:${text}`),
    startFresh: async () => ({ ok: true, error: null, agentId: "a2" }),
    reopen: async (r: { storyId: string }) => void calls.push(`reopen:${r.storyId}`),
    retryStep: async () => ({ ok: true, error: null, agentId: "a2" }),
    closedPr: async () => null,
    raiseCap: async () => void calls.push("raiseCap"),
    leaveStopped: async (r: { storyId: string }) => void calls.push(`leave:${r.storyId}`),
    stepRunning: async () => false,
  } as unknown as GatePort;
  const activityFile = join(dir, "activity.jsonl");
  const ctx = { port, loop: {} as LoopControlPort, connected: async () => connected, activityFile, now: () => new Date("2026-01-02T03:04:05.000Z") };
  const lines = () => readFileSync(activityFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { ctx, calls, boards, lines };
}

test("retry on a blocked story reopens it, reports ok, and logs one line", async () => {
  // Arrange: a blocked story with no agent, so a retry is a plain reopen.
  const { ctx, calls, boards, lines } = setup({ status: "blocked", agent: null, waitingOn: null, blockKind: "step" });
  const result = await dispatch({ action: "retry", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.deepEqual(calls, ["reopen:V1"]);
  // The repo and initiative reach the port as the board key.
  assert.ok(boards.length > 0 && boards.every((b) => b === BOARD));
  assert.deepEqual(lines(), [
    { at: "2026-01-02T03:04:05.000Z", who: "you", action: "retry", story: "V1", ok: true, error: null },
  ]);
});

test("retry on an implementing story refuses and says what the story is now", async () => {
  const { ctx, calls } = setup({ status: "implementing", agent: "a1", waitingOn: null });
  const result = await dispatch({ action: "retry", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /implementing/);
  assert.deepEqual(result.state, { storyId: "V1", status: "implementing", blockKind: "" });
  assert.deepEqual(calls, []);
});

test("not connected refuses nudge with the Not-connected text but still runs leave", async () => {
  const blocked: GateStory = { status: "blocked", agent: "a1", waitingOn: null, blockKind: "cost-cap" };
  const nudge = setup(blocked, false);
  const refused = await dispatch({ action: "nudge", ...ref }, nudge.ctx);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "Not connected — open the Control Room from Paseo");
  assert.deepEqual(refused.state, { storyId: "V1", status: "blocked", blockKind: "cost-cap" });
  assert.deepEqual(nudge.calls, []);

  const leave = setup(blocked, false);
  const left = await dispatch({ action: "leave", ...ref }, leave.ctx);
  assert.equal(left.ok, true);
  assert.deepEqual(leave.calls, ["leave:V1"]);
});

test("a bad input refuses without calling the port, and is still logged", async () => {
  const { ctx, calls, lines } = setup({ status: "blocked", agent: null, waitingOn: null });
  const result = await dispatch({ action: "explode", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.ok(result.error);
  assert.equal(result.state, null);
  assert.deepEqual(calls, []);
  assert.equal(lines().length, 1);
  assert.equal(lines()[0].ok, false);
});

test("each call appends one activity line, refusals included", async () => {
  const { ctx, lines } = setup({ status: "implementing", agent: "a1", waitingOn: null });
  await dispatch({ action: "retry", ...ref }, ctx);
  await dispatch({ action: "leave", ...ref }, ctx);
  const written = lines();
  assert.equal(written.length, 2);
  assert.deepEqual(written.map((l) => [l.action, l.story, l.ok]), [["retry", "V1", false], ["leave", "V1", false]]);
  assert.match(written[0].error, /implementing/);
});
