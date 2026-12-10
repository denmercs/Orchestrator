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
function setup(
  story: GateStory | null,
  connected = true,
  options: { session?: "open" | "ended"; running?: boolean; raiseError?: string | null; autoCap?: boolean; autoRound?: boolean; grantError?: string | null } = {},
) {
  const calls: string[] = [];
  const boards: string[] = [];
  const port = {
    story: async (r: { board: string }) => {
      boards.push(r.board);
      return story;
    },
    session: async () => options.session ?? "open",
    send: async (_id: string, text: string) => void calls.push(`send:${text}`),
    startFresh: async () => ({ ok: true, error: null, agentId: "a2" }),
    reopen: async (r: { storyId: string }) => void calls.push(`reopen:${r.storyId}`),
    retryStep: async (_r: unknown, o?: { capUsd?: number }) => {
      calls.push(`retryStep:${o?.capUsd}`);
      return { ok: true, error: null, agentId: "a2" };
    },
    raiseCapTo: async (_r: unknown, usd: number) => {
      calls.push(`raiseCapTo:${usd}`);
      return { error: options.raiseError ?? null };
    },
    capInfo: async () => ({ capUsd: 10, baseUsd: 5 }),
    roundInfo: async () => ({ round: 3, limit: 3, findings: ["Null check missing in parse()"] }),
    grantRound: async () => {
      calls.push("grantRound");
      return { error: options.grantError ?? null };
    },
    closedPr: async () => null,
    raiseCap: async () => void calls.push("raiseCap"),
    leaveStopped: async (r: { storyId: string }) => void calls.push(`leave:${r.storyId}`),
    stepRunning: async () => options.running ?? false,
  } as unknown as GatePort;
  const activityFile = join(dir, "activity.jsonl");
  const autoConfirm = { cap: options.autoCap ?? false, round: options.autoRound ?? false, parallel: false };
  const ctx = {
    port,
    loop: {} as LoopControlPort,
    connected: async () => connected,
    activityFile,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    autoConfirm,
    setAutoConfirm: async (kind: "cap" | "round", on: boolean) => void calls.push(`setAutoConfirm:${kind}:${on}`),
  };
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

const capBlocked: GateStory = { status: "blocked", agent: "a1", waitingOn: null, blockKind: "cost-cap", title: "Demo story" };

test("raise-cap without confirmed asks first: the story, the cap now and the cap it would become, and writes nothing", async () => {
  // Arrange: no capUsd, so the target is the current cap plus the base cap.
  const { ctx, calls } = setup(capBlocked, true, { running: true });
  const result = await dispatch({ action: "raise-cap", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "confirm");
  assert.deepEqual(result.confirm, { kind: "cap", story: { storyId: "V1", title: "Demo story" }, fromUsd: 10, toUsd: 15 });
  assert.deepEqual(calls, []);
});

test("raise-cap confirmed writes the chosen cap and messages an open session whose step is running", async () => {
  const { ctx, calls } = setup(capBlocked, true, { running: true });
  const result = await dispatch({ action: "raise-cap", ...ref, confirmed: true, capUsd: 22 }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.agentId, "a1");
  assert.equal(calls[0], "raiseCapTo:22");
  assert.match(calls[1], /^send:/);
});

test("raise-cap confirmed with no capUsd raises by the base cap", async () => {
  const { ctx, calls } = setup(capBlocked);
  await dispatch({ action: "raise-cap", ...ref, confirmed: true }, ctx);
  assert.deepEqual(calls, ["raiseCapTo:15"]);
});

test("raise-cap with auto-confirm on for caps runs without the confirm, but a custom cap still asks", async () => {
  const auto = setup(capBlocked, true, { autoCap: true });
  const ran = await dispatch({ action: "raise-cap", ...ref, capUsd: 12 }, auto.ctx);
  assert.equal(ran.ok, true);
  assert.deepEqual(auto.calls, ["raiseCapTo:12"]);

  const custom = setup(capBlocked, true, { autoCap: true });
  const asked = await dispatch({ action: "raise-cap", ...ref, capUsd: 12, custom: true }, custom.ctx);
  assert.equal(asked.error, "confirm");
  assert.deepEqual(custom.calls, []);
});

test("raise-cap on an ended session starts the step again with the chosen cap", async () => {
  const { ctx, calls } = setup(capBlocked, true, { running: true, session: "ended" });
  const result = await dispatch({ action: "raise-cap", ...ref, confirmed: true, capUsd: 22 }, ctx);
  assert.equal(result.agentId, "a2");
  assert.deepEqual(calls, ["retryStep:22"]);
});

test("raise-cap needs Paseo only when an agent has to be woken", async () => {
  // A step that is already done wakes nobody, so it runs while disconnected.
  const done = setup(capBlocked, false, { running: false });
  assert.equal((await dispatch({ action: "raise-cap", ...ref, confirmed: true }, done.ctx)).ok, true);
  assert.deepEqual(done.calls, ["raiseCapTo:15"]);

  // A running step does, so it refuses with the Not-connected text and writes nothing.
  const running = setup(capBlocked, false, { running: true });
  const refused = await dispatch({ action: "raise-cap", ...ref, confirmed: true }, running.ctx);
  assert.equal(refused.error, "Not connected — open the Control Room from Paseo");
  assert.deepEqual(running.calls, []);
});

test("raise-cap refuses a cap at or below spend (the port's refusal) and wakes nobody", async () => {
  const { ctx, calls } = setup(capBlocked, true, { running: true, raiseError: "V1's cap must be above its spend of 12.00." });
  const result = await dispatch({ action: "raise-cap", ...ref, confirmed: true, capUsd: 12 }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V1's cap must be above its spend of 12.00.");
  assert.deepEqual(calls, ["raiseCapTo:12"]);
});

test("raise-cap on a story that is no longer on a cost cap refuses and writes nothing", async () => {
  const { ctx, calls } = setup({ status: "implementing", agent: "a1", waitingOn: null });
  const result = await dispatch({ action: "raise-cap", ...ref, confirmed: true }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /not blocked on a cost cap/);
  assert.deepEqual(calls, []);
});

const atLimit: GateStory = {
  status: "blocked",
  agent: null,
  waitingOn: null,
  blockKind: "step",
  title: "Demo story",
  blockedReason: "Review still has 1 blocking finding after 3 rounds; see ## Review findings in the worktree.",
};

test("grant-round without confirmed asks first: the findings and the round numbers, no money, and starts nothing", async () => {
  const { ctx, calls } = setup(atLimit);
  const result = await dispatch({ action: "grant-round", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "confirm");
  assert.deepEqual(result.confirm, {
    kind: "round",
    story: { storyId: "V1", title: "Demo story" },
    findings: ["Null check missing in parse()"],
    round: 3,
    limit: 3,
  });
  assert.deepEqual(calls, []);
});

test("grant-round confirmed grants the round through the port, and auto-confirm for rounds skips the ask", async () => {
  const confirmed = setup(atLimit);
  assert.equal((await dispatch({ action: "grant-round", ...ref, confirmed: true }, confirmed.ctx)).ok, true);
  assert.deepEqual(confirmed.calls, ["grantRound"]);

  const auto = setup(atLimit, true, { autoRound: true });
  assert.equal((await dispatch({ action: "grant-round", ...ref }, auto.ctx)).ok, true);
  assert.deepEqual(auto.calls, ["grantRound"]);

  // Auto-confirm for caps does not cover rounds.
  const capOnly = setup(atLimit, true, { autoCap: true });
  assert.equal((await dispatch({ action: "grant-round", ...ref }, capOnly.ctx)).error, "confirm");
  assert.deepEqual(capOnly.calls, []);
});

test("grant-round refuses a story that is not at the round limit, and needs Paseo", async () => {
  const off = setup({ status: "blocked", agent: null, waitingOn: null, blockKind: "step", blockedReason: "Implement is blocked." });
  const refused = await dispatch({ action: "grant-round", ...ref, confirmed: true }, off.ctx);
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /not at the review round limit/);
  assert.deepEqual(off.calls, []);

  const offline = setup(atLimit, false);
  const result = await dispatch({ action: "grant-round", ...ref, confirmed: true }, offline.ctx);
  assert.equal(result.error, "Not connected — open the Control Room from Paseo");
  assert.deepEqual(offline.calls, []);
});

test("grant-round passes the loop's refusal through", async () => {
  const { ctx } = setup(atLimit, true, { grantError: "V1 belongs to a factory slice." });
  const result = await dispatch({ action: "grant-round", ...ref, confirmed: true }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V1 belongs to a factory slice.");
});

test("set-auto-confirm writes through the context and logs a line with no story", async () => {
  const { ctx, calls, lines } = setup(null);
  const result = await dispatch({ action: "set-auto-confirm", kind: "round", on: true }, ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["setAutoConfirm:round:true"]);
  assert.deepEqual(lines(), [
    { at: "2026-01-02T03:04:05.000Z", who: "you", action: "set-auto-confirm", story: null, ok: true, error: null },
  ]);

  const bad = await dispatch({ action: "set-auto-confirm", kind: "parallel", on: true }, ctx);
  assert.equal(bad.ok, false);
  assert.deepEqual(calls, ["setAutoConfirm:round:true"]);
});
