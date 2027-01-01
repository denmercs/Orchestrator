// size-ceiling: 1332
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { FreshPort } from "./compactor";
import type { ContextAction, ContextConfig } from "../shared/context";
import type { TelemetryRow } from "./context-telemetry";
import { createContextWatch, MANAGER_STAYS, paseoPort, type LoopHandover, type TurnEnded, type WatchAgent, type WatchPort } from "./context-watch";
import type { ContextWatchSnapshot, ContextWatchStore } from "./context-watch-store";

type Item = TurnEnded["timeline"][number];

// A fake port: agents are set per test, and every row and sent message is captured.
const HALF: ContextConfig["default"] = { warn: 50, act: 75, mode: "fresh" };

// Every step at 50/75, which is 100k/150k on the 200k window these tests use.
const ALL_HALF: ContextConfig = { default: HALF, plan: HALF, implement: HALF, review: HALF, autoCompact: true };

// The same, with every step set to compact at act %.
const COMPACT: ContextConfig["default"] = { ...HALF, mode: "compact" };
const ALL_COMPACT: ContextConfig = { default: COMPACT, plan: COMPACT, implement: COMPACT, review: COMPACT, autoCompact: true };

function fakePort(agents: Record<string, WatchAgent>, autoCompact = false, config: ContextConfig = ALL_HALF) {
  const rows: TelemetryRow[] = [];
  const sent: [string, string][] = [];
  const fresh: string[] = [];
  // Whether a loop agent still owns its step; tests flip it, and every call is captured.
  const step = { active: true, calls: [] as string[] };
  // The handoff turn waits on this, so a test can hold a fresh compact mid-way.
  let handoffGate: Promise<void> = Promise.resolve();
  const freshPort: FreshPort = {
    session: async (id) =>
      agents[id]
        ? { workspaceId: "ws1", cwd: "/repo", config: { provider: "claude/opus" }, title: id, labels: agents[id].labels, running: false }
        : null,
    handoff: async (id) => {
      fresh.push(`handoff ${id}`);
      await handoffGate;
    },
    create: async (input) => {
      fresh.push(`create ${input.labels["context-from"]}`);
      return "f1";
    },
    archive: async (id) => {
      fresh.push(`archive ${id}`);
    },
    loopPrompt: async () => null,
    handOver: async () => undefined,
  };
  const port: WatchPort = {
    readAgent: async (id) => agents[id] ?? null,
    send: async (id, text) => {
      sent.push([id, text]);
    },
    record: async (row) => {
      rows.push(row);
    },
    policy: async () => config,
    autoCompact: async () => autoCompact,
    now: () => "2026-10-07T12:00:00.000Z",
    fresh: freshPort,
    stepActive: async (_labels, id) => {
      step.calls.push(id);
      return step.active;
    },
  };
  return {
    port,
    step,
    rows,
    sent,
    fresh,
    holdHandoff(gate: Promise<void>) {
      handoffGate = gate;
    },
  };
}

function agent(
  used: number | null,
  labels: Record<string, string> = {},
  commands = ["compact"],
  model: string | null = null,
  costUsd: number | null = null,
  busy: { running?: boolean; pendingPermissions?: boolean } = {},
): WatchAgent {
  return {
    usage: used === null ? null : { contextWindowUsedTokens: used, contextWindowMaxTokens: 200_000 },
    commands: commands.map((name) => ({ name })),
    labels,
    model,
    costUsd,
    running: busy.running ?? false,
    pendingPermissions: busy.pendingPermissions ?? false,
  };
}

function turn(
  id: string,
  timeline: Item[] = [],
  { turnId = null, outcome = { kind: "completed" } }: Partial<Pick<TurnEnded, "turnId" | "outcome">> = {},
): TurnEnded {
  return { agent: { id, provider: "claude" }, timeline, turnId, outcome };
}

test("onTurnEnded: one turn end writes one turn row with provider and step", async () => {
  const { port, rows } = fakePort({
    a1: agent(
      40_000,
      { "loop-step": "implement", "loop-story": "S2", "loop-initiative": "telemetry" },
      ["compact"],
      null,
      0.42,
    ),
  });
  await createContextWatch(port).onTurnEnded(turn("a1"));

  assert.deepEqual(rows, [
    {
      at: "2026-10-07T12:00:00.000Z",
      agentId: "a1",
      provider: "claude",
      step: "implement",
      used: 40_000,
      max: 200_000,
      event: "turn",
      model: null,
      cycle: null,
      story: "S2",
      initiative: "telemetry",
      phase: null,
      costUsd: 0.42,
      explore: { reads: 0, searches: 0, files: 0, chars: 0, edited: false },
      turnId: null,
      turnCostUsd: 0.42,
      toolCalls: 0,
      toolErrors: 0,
    },
  ]);
});

test("onTurnEnded: an advisor turn writes a turn row with step advisor and its story", async () => {
  const { port, rows } = fakePort({
    a1: agent(30_000, { "loop-step": "advisor", "loop-story": "S4", "loop-initiative": "industry-parity" }),
  });
  await createContextWatch(port).onTurnEnded(turn("a1"));

  assert.deepEqual(
    rows.map((r) => [r.event, r.step, r.story, r.initiative]),
    [["turn", "advisor", "S4", "industry-parity"]],
  );
});

test("onTurnEnded: a loop-brief label puts brief on turn and turn.stopped rows; no or a non-numeric label gives none", async () => {
  const { port, rows } = fakePort({
    a1: agent(40_000, { "loop-step": "implement", "loop-brief": "3" }),
    a2: agent(40_000, { "loop-step": "implement" }),
    a3: agent(40_000, { "loop-step": "implement", "loop-brief": "many" }),
  });
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1"));
  await watch.onTurnEnded(turn("a1", [], { turnId: "t2", outcome: { kind: "canceled", reason: "user" } }));
  await watch.onTurnEnded(turn("a2"));
  await watch.onTurnEnded(turn("a3"));

  assert.deepEqual(
    rows.map((r) => [r.agentId, r.event, "brief" in r ? r.brief : "absent"]),
    [["a1", "turn", 3], ["a1", "turn.stopped", 3], ["a2", "turn", "absent"], ["a3", "turn", "absent"]],
  );
});

test("onTurnEnded: the same turn end twice, at once or later, writes one turn row", async () => {
  const { port, rows } = fakePort({ a1: agent(40_000) });
  const watch = createContextWatch(port);
  await Promise.all([watch.onTurnEnded(turn("a1", [], { turnId: "t1" })), watch.onTurnEnded(turn("a1", [], { turnId: "t1" }))]);
  await watch.onTurnEnded(turn("a1", [], { turnId: "t1" }));
  assert.deepEqual(rows.map((r) => [r.event, r.turnId]), [["turn", "t1"]]);

  await watch.onTurnEnded(turn("a1", [], { turnId: "t2" }));
  assert.deepEqual(rows.map((r) => [r.event, r.turnId]), [["turn", "t1"], ["turn", "t2"]]);
});

test("onTurnEnded: a turn row's cost is null when the agent reports none", async () => {
  const { port, rows } = fakePort({ a1: agent(40_000) });
  await createContextWatch(port).onTurnEnded(turn("a1"));

  assert.deepEqual(
    rows.map((r) => [r.event, r.costUsd]),
    [["turn", null]],
  );
});

test("onTurnEnded: a turn row carries the agent's model and its loop cycle, story and initiative", async () => {
  const { port, rows } = fakePort({
    a1: agent(
      40_000,
      { "loop-step": "implement", "loop-cycle": "2", "loop-story": "S6", "loop-initiative": "skills" },
      ["compact"],
      "opus",
    ),
    a2: agent(40_000),
  });
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1"));
  await watch.onTurnEnded(turn("a2"));

  assert.deepEqual(
    rows.map((r) => [r.agentId, r.model, r.cycle, r.story, r.initiative]),
    [
      ["a1", "opus", 2, "S6", "skills"],
      ["a2", null, null, null, null],
    ],
  );
});

test("onTurnEnded: a loop-phase label is recorded as the row's phase, and no label records null", async () => {
  const { port, rows } = fakePort({
    a1: agent(40_000, { "loop-step": "implement", "loop-story": "S1", "loop-initiative": "skills", "loop-phase": "2-b" }),
    a2: agent(40_000, { "loop-step": "implement", "loop-story": "S1", "loop-initiative": "skills" }),
  });
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1"));
  await watch.onTurnEnded(turn("a2"));

  // Story ids repeat across phases, so the phase must reach the row for spend to be keyed apart.
  assert.deepEqual(
    rows.map((r) => [r.agentId, r.phase]),
    [
      ["a1", "2-b"],
      ["a2", null],
    ],
  );
});

test("onTurnEnded: a loop-cycle label that is not all digits records a null cycle", async () => {
  const { port, rows } = fakePort({
    a1: agent(40_000, { "loop-cycle": "x" }),
    a2: agent(40_000, { "loop-cycle": "" }),
    a3: agent(40_000, { "loop-cycle": "0x10" }),
  });
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1"));
  await watch.onTurnEnded(turn("a2"));
  await watch.onTurnEnded(turn("a3"));

  assert.deepEqual(
    rows.map((r) => [r.agentId, r.cycle]),
    [
      ["a1", null],
      ["a2", null],
      ["a3", null],
    ],
  );
});

test("onTurnEnded: crossing 100k on two turns writes a single warning row", async () => {
  const agents = { a1: agent(110_000) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1"));
  agents.a1 = agent(120_000);
  await watch.onTurnEnded(turn("a1"));

  assert.deepEqual(
    rows.map((r) => [r.event, r.level]),
    [
      ["turn", undefined],
      ["warning", "amber"],
      ["turn", undefined],
    ],
  );
});

test("onTurnEnded: a Basic session still writes a turn row with null used", async () => {
  const { port, rows } = fakePort({ a1: agent(null, {}, []) });
  await createContextWatch(port).onTurnEnded(turn("a1"));

  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, "turn");
  assert.equal(rows[0].used, null);
  assert.equal(rows[0].step, null);
});

test("onTurnEnded: an unknown agent writes no row", async () => {
  const { port, rows } = fakePort({});
  await createContextWatch(port).onTurnEnded(turn("gone"));
  assert.deepEqual(rows, []);
});

const user: Item = { type: "user_message" };
const reply: Item = { type: "assistant_message" };
const compacted: Item = { type: "compaction", status: "completed", preTokens: 160_000 };

test("onTurnEnded: a canceled or failed turn end writes turn.stopped, not turn, and still counts its items and warns", async () => {
  const agents = { a1: agent(160_000) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  agents.a1 = agent(30_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted], { outcome: { kind: "canceled", reason: "x" } }));
  agents.a1 = agent(160_000);
  await watch.onTurnEnded(
    turn("a1", [user, reply, user, compacted, user], { outcome: { kind: "failed", error: { message: "boom" } } }),
  );
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted, user, reply]));

  // The compaction is counted once and re-arms the warning; only completed turn ends write a turn row.
  assert.deepEqual(
    rows.map((r) => [r.event, r.used]),
    [
      ["turn", 160_000],
      ["warning", 160_000],
      ["compact.native", 30_000],
      ["turn.stopped", 30_000],
      ["turn.stopped", 160_000],
      ["warning", 160_000],
      ["turn", 160_000],
    ],
  );
});

test("onTurnEnded: turnCostUsd is this turn's share of the session's running costUsd", async () => {
  const agents = { a1: agent(40_000, {}, ["compact"], null, 0.5) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  agents.a1 = agent(40_000, {}, ["compact"], null, 1.25);
  // A canceled turn's spend goes on its own turn.stopped row, so an agent whose last turn fails still counts.
  await watch.onTurnEnded(turn("a1", [user, reply, user], { outcome: { kind: "canceled", reason: "x" } }));
  agents.a1 = agent(40_000, {}, ["compact"], null, 2);
  await watch.onTurnEnded(turn("a1", [user, reply, user, user, reply]));

  assert.deepEqual(
    rows.map((r) => [r.event, r.costUsd, r.turnCostUsd]),
    [["turn", 0.5, 0.5], ["turn.stopped", 1.25, 0.75], ["turn", 2, 0.75]],
  );
  assert.equal(rows.reduce((sum, r) => sum + (r.turnCostUsd ?? 0), 0), rows[rows.length - 1].costUsd);
});

test("onTurnEnded: turnCostUsd is null when the cost is null or the session was first seen mid-way", async () => {
  const agents = { none: agent(40_000), mid: agent(40_000, {}, ["compact"], null, 3) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("none", [user, reply]));
  await watch.onTurnEnded(turn("mid", [user, reply, user, reply]));
  agents.mid = agent(40_000, {}, ["compact"], null, 3.5);
  await watch.onTurnEnded(turn("mid", [user, reply, user, reply, user, reply]));

  assert.deepEqual(
    rows.map((r) => [r.agentId, r.costUsd, r.turnCostUsd]),
    [["none", null, null], ["mid", 3, null], ["mid", 3.5, 0.5]],
  );
});

test("onTurnEnded: a turn row counts its tool calls and failures, only over items not seen in earlier turns", async () => {
  const done: Item = { type: "tool_call", status: "completed", detail: { type: "read", filePath: "a.ts" } };
  const failed: Item = { type: "tool_call", status: "failed", detail: { type: "shell", command: "false" } };
  const { port, rows } = fakePort({ a1: agent(40_000) });
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, done, failed, done]));
  await watch.onTurnEnded(turn("a1", [user, done, failed, done, user, done], { outcome: { kind: "canceled", reason: "x" } }));

  assert.deepEqual(
    rows.map((r) => [r.event, r.toolCalls, r.toolErrors]),
    [["turn", 3, 1], ["turn.stopped", 1, 0]],
  );
});

const TOOL_CALL: Item = { type: "tool_call", status: "completed", detail: { type: "shell", command: "ls" } };
type Times = { name: string; ms: number }[];
const BASH: Times = [{ name: "Bash", ms: 88_000 }];

// An agent on a loop story (the only seats whose tool times are read), with the transcript readers faked.
function toolMsRun(answer: Times | undefined, over: Partial<WatchAgent> = {}, provider = "claude", store?: ContextWatchStore, calls: Item[] = [TOOL_CALL]) {
  const queries: unknown[] = [];
  const { port, rows } = fakePort({ a1: { ...agent(40_000, { "loop-story": "S1" }), cwd: "/repo", sessionId: "s1", ...over } });
  const reader = (query: unknown) => {
    queries.push(query);
    return answer;
  };
  const watch = createContextWatch(port, store, { claude: reader, gemini: reader });
  const end = () => watch.onTurnEnded({ ...turn("a1", calls), agent: { id: "a1", provider } });
  return { end, rows, queries };
}

test("onTurnEnded: a Claude loop-story turn row carries toolMs read over the agent's folder, session and window", async () => {
  // Arrange
  const { end, rows, queries } = toolMsRun(BASH);
  // Act
  await end();
  // Assert: no earlier turn end, so the window starts at 0.
  assert.deepEqual(rows[0].toolMs, BASH);
  assert.deepEqual(queries, [{ cwd: "/repo", sessionId: "s1", from: 0, to: Date.parse("2026-10-07T12:00:00.000Z") }]);
});

test("onTurnEnded: no toolMs key when the reader finds nothing, or when the provider, loop-story label or cwd rules the read out", async () => {
  // Arrange and act: each run would carry toolMs if the read happened, so the missing key shows the rule held.
  const unreadable = toolMsRun(undefined);
  const empty = toolMsRun([]);
  const cursor = toolMsRun(BASH, {}, "cursor");
  const unlabeled = toolMsRun(BASH, { labels: {} });
  const noCwd = toolMsRun(BASH, { cwd: undefined });
  const runs = [unreadable, empty, cursor, unlabeled, noCwd];
  for (const run of runs) await run.end();
  // Assert
  for (const run of runs) assert.equal("toolMs" in run.rows[0], false);
  assert.deepEqual(runs.map((r) => r.queries.length), [1, 1, 0, 0, 0]);
  // A Claude seat is never marked, even when nothing was read.
  for (const run of [unreadable, empty, unlabeled, noCwd]) assert.equal("toolMsUnavailable" in run.rows[0], false);
});

test("onTurnEnded: a Gemini loop-story turn row carries toolMs from the Gemini reader", async () => {
  // Arrange
  const { end, rows, queries } = toolMsRun(BASH, {}, "gemini");
  // Act
  await end();
  // Assert: read over the same query, and no marker when there is timing.
  assert.deepEqual(rows[0].toolMs, BASH);
  assert.equal("toolMsUnavailable" in rows[0], false);
  assert.equal(queries.length, 1);
});

test("onTurnEnded: a Gemini turn with no timing, and a Cursor turn with no reader, are marked not available, never empty", async () => {
  // Arrange and act
  const gemini = toolMsRun(undefined, {}, "gemini");
  const cursor = toolMsRun(BASH, {}, "cursor");
  const unlabeled = toolMsRun(undefined, { labels: {} }, "gemini");
  for (const run of [gemini, cursor, unlabeled]) await run.end();
  // Assert: the marker names the provider; a seat outside a loop story gets nothing.
  assert.equal(gemini.rows[0].toolMsUnavailable, "gemini");
  assert.equal(cursor.rows[0].toolMsUnavailable, "cursor");
  assert.equal("toolMs" in gemini.rows[0], false);
  assert.equal("toolMsUnavailable" in unlabeled.rows[0], false);
});

test("onTurnEnded: a Gemini or Cursor turn that called no tool is not marked, since there was nothing to time", async () => {
  // Arrange: the same seats as the marked case, but the turn's timeline holds no tool call.
  const gemini = toolMsRun(undefined, {}, "gemini", undefined, []);
  const cursor = toolMsRun(undefined, {}, "cursor", undefined, []);
  const called = toolMsRun(undefined, {}, "gemini");
  // Act
  for (const run of [gemini, cursor, called]) await run.end();
  // Assert: the zero-call rows stay unmarked; the same seat with a call is marked.
  assert.equal("toolMsUnavailable" in gemini.rows[0], false);
  assert.equal("toolMsUnavailable" in cursor.rows[0], false);
  assert.equal(called.rows[0].toolMsUnavailable, "gemini");
});

test("onTurnEnded: without a session id the query has no sessionId key", async () => {
  // Arrange
  const { end, queries } = toolMsRun(BASH, { sessionId: undefined });
  // Act
  await end();
  // Assert: the reader falls back to the newest file in the window.
  assert.deepEqual(queries, [{ cwd: "/repo", from: 0, to: Date.parse("2026-10-07T12:00:00.000Z") }]);
});

test("onTurnEnded: a restart keeps the last turn time, so the next window does not reread earlier calls", async () => {
  // Arrange: a first run ends a turn and saves its snapshot.
  let saved: ContextWatchSnapshot | undefined;
  const store: ContextWatchStore = {
    load: () => saved ?? { version: 1, sessions: {}, pendingFresh: {}, autoPending: [] },
    save: (snapshot) => {
      saved = snapshot;
    },
  };
  await toolMsRun(BASH, {}, "claude", store).end();
  // Act: a second run (the restart) ends the next turn.
  const { end, queries } = toolMsRun(BASH, {}, "claude", store);
  await end();
  // Assert: the window starts at the first run's turn end, not 0.
  assert.deepEqual(queries, [{ cwd: "/repo", sessionId: "s1", from: Date.parse("2026-10-07T12:00:00.000Z"), to: Date.parse("2026-10-07T12:00:00.000Z") }]);
});

test("onTurnEnded: only turn rows carry turnCostUsd", async () => {
  const { port, rows } = fakePort({ a1: agent(160_000, {}, ["compact"], null, 1) });
  await createContextWatch(port).onTurnEnded(turn("a1", [user, reply]));

  assert.deepEqual(
    rows.map((r) => [r.event, "turnCostUsd" in r]),
    [["turn", true], ["warning", false]],
  );
});

test("onTurnEnded: a new completed compaction item writes compact.native and re-arms warnings", async () => {
  const agents = { a1: agent(160_000) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  agents.a1 = agent(30_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted]));
  agents.a1 = agent(160_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted, user, reply]));

  assert.deepEqual(
    rows.map((r) => [r.event, r.used, r.preTokens ?? r.level ?? null]),
    [
      ["turn", 160_000, null],
      ["warning", 160_000, "red"],
      ["compact.native", 30_000, 160_000],
      ["turn", 30_000, null],
      ["turn", 160_000, null],
      ["warning", 160_000, "red"],
    ],
  );
});

test("onTurnEnded: a sharp drop with no compaction item writes compact.inferred", async () => {
  const agents = { a1: agent(130_000) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  agents.a1 = agent(40_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, reply]));

  const inferred = rows.filter((r) => r.event === "compact.inferred");
  assert.equal(inferred.length, 1);
  assert.equal(inferred[0].preTokens, 130_000);
  assert.equal(inferred[0].used, 40_000);
});

test("onTurnEnded: a compaction item already seen is not counted again", async () => {
  const agents = { a1: agent(30_000) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, compacted]));
  agents.a1 = agent(35_000);
  await watch.onTurnEnded(turn("a1", [user, compacted, user, reply]));

  assert.equal(rows.filter((r) => r.event === "compact.native").length, 1);
});

test("onTurnEnded: on first sight, a compaction before the last user message is not counted", async () => {
  const { port, rows } = fakePort({ a1: agent(30_000) });
  await createContextWatch(port).onTurnEnded(turn("a1", [user, compacted, user, reply]));

  assert.deepEqual(
    rows.map((r) => r.event),
    ["turn"],
  );
});

test("act compact: a native session gets /compact with the keep-list", async () => {
  const { port, sent, rows } = fakePort({ a1: agent(120_000) });
  const result = await createContextWatch(port).act({ agentId: "a1", action: "compact" });

  assert.deepEqual(result, { ok: true, error: null, agentId: "a1" });
  assert.deepEqual(sent, [["a1", "/compact Keep: .harness/state.md, files changed this session, failing tests and their output."]]);
  // The compact.native row comes from the next turn end, which sees the compaction item.
  assert.deepEqual(rows, []);
});

test("act compact: a loop agent's keep-list adds its step and story", async () => {
  const { port, sent } = fakePort({ a1: agent(120_000, { "loop-step": "implement", "loop-story": "S2" }) });
  await createContextWatch(port).act({ agentId: "a1", action: "compact" });

  assert.equal(
    sent[0][1],
    "/compact Keep: .harness/state.md, files changed this session, failing tests and their output, step implement, story S2.",
  );
});

test("act remind: writes a remind row and waits for red", async () => {
  const agents = { a1: agent(90_000) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1"));
  assert.deepEqual(await watch.act({ agentId: "a1", action: "remind" }), { ok: true, error: null, agentId: "a1" });
  agents.a1 = agent(120_000);
  await watch.onTurnEnded(turn("a1"));
  agents.a1 = agent(155_000);
  await watch.onTurnEnded(turn("a1"));

  assert.deepEqual(
    rows.map((r) => [r.event, r.level ?? null]),
    [
      ["turn", null],
      ["remind", null],
      ["turn", null],
      ["turn", null],
      ["warning", "red"],
    ],
  );
  assert.equal(rows[1].used, 90_000);
});

test("act ignore: writes an ignore row and silences warnings", async () => {
  const agents = { a1: agent(90_000) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1"));
  await watch.act({ agentId: "a1", action: "ignore" });
  agents.a1 = agent(160_000);
  await watch.onTurnEnded(turn("a1"));

  assert.deepEqual(
    rows.map((r) => r.event),
    ["turn", "ignore", "turn"],
  );
});

test("act compact on a session without /compact runs the fresh adapter", async () => {
  const { port, sent, fresh } = fakePort({ a2: agent(120_000, {}, ["review"]) });
  const result = await createContextWatch(port).act({ agentId: "a2", action: "compact" });

  assert.deepEqual(result, { ok: true, error: null, agentId: "f1" });
  assert.deepEqual(fresh, ["handoff a2", "create a2", "archive a2"]);
  assert.deepEqual(sent, []);
});

test("act fresh on a native session runs the fresh adapter and returns the new id", async () => {
  const { port, sent, fresh } = fakePort({ a1: agent(120_000) });
  const result = await createContextWatch(port).act({ agentId: "a1", action: "fresh" });

  assert.deepEqual(result, { ok: true, error: null, agentId: "f1" });
  assert.deepEqual(fresh, ["handoff a1", "create a1", "archive a1"]);
  assert.deepEqual(sent, []);
});

test("act fresh: a second press while the session is handing over is refused", async () => {
  const { port, fresh, holdHandoff } = fakePort({ a1: agent(120_000) });
  let release = () => {};
  holdHandoff(new Promise<void>((done) => (release = done)));
  const watch = createContextWatch(port);

  const first = watch.act({ agentId: "a1", action: "fresh" });
  const second = await watch.act({ agentId: "a1", action: "fresh" });
  release();

  assert.deepEqual(second, { ok: false, error: "That session is already starting fresh.", agentId: null });
  assert.deepEqual(await first, { ok: true, error: null, agentId: "f1" });
  assert.deepEqual(fresh, ["handoff a1", "create a1", "archive a1"]);
});

test("act fresh: a failed fresh compact returns its error", async () => {
  const { port } = fakePort({ a1: agent(120_000) });
  port.fresh.create = async () => {
    throw new Error("create failed");
  };

  assert.deepEqual(await createContextWatch(port).act({ agentId: "a1", action: "fresh" }), {
    ok: false,
    error: "create failed",
    agentId: null,
  });
});

test("the new session's first turn end writes compact.fresh with the old used as preTokens", async () => {
  const agents: Record<string, WatchAgent> = { a1: agent(130_000, { "loop-step": "implement" }) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1"));
  await watch.act({ agentId: "a1", action: "fresh" });
  agents.f1 = agent(20_000, { "loop-step": "implement", "context-from": "a1" });
  await watch.onTurnEnded(turn("f1", [user, reply]));
  agents.f1 = agent(25_000, { "loop-step": "implement", "context-from": "a1" });
  await watch.onTurnEnded(turn("f1", [user, reply, user, reply]));

  assert.deepEqual(
    rows.map((r) => [r.agentId, r.event, r.used, r.preTokens ?? r.level ?? null]),
    [
      ["a1", "turn", 130_000, null],
      ["a1", "warning", 130_000, "amber"],
      ["f1", "compact.fresh", 20_000, 130_000],
      ["f1", "turn", 20_000, null],
      ["f1", "turn", 25_000, null],
    ],
  );
  assert.equal(rows[2].step, "implement");
});

test("act before any turn end still treats the first turn end as first sight", async () => {
  const { port, rows } = fakePort({ a1: agent(30_000) });
  const watch = createContextWatch(port);
  await watch.act({ agentId: "a1", action: "remind" });
  await watch.onTurnEnded(turn("a1", [user, compacted, user, reply]));

  assert.deepEqual(
    rows.map((r) => r.event),
    ["remind", "turn"],
  );
});

test("sessions: a seen agent's stored reading and memory, an unseen one read on demand, a gone one null", async () => {
  const agents: Record<string, WatchAgent> = { a: { ...agent(160_000), started: false }, new: { ...agent(40_000, {}, []), started: false } };
  const { port } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a"));
  await watch.act({ agentId: "a", action: "remind" });
  // The stored reading is from the last turn end, not a fresh read.
  agents.a = agent(170_000);

  assert.deepEqual(await watch.sessions(["a", "new", "gone"]), [
    {
      agentId: "a",
      reading: { used: 160_000, max: 200_000, level: "red", capability: "full", strategy: "native" },
      warned: ["red"],
      mode: "remind",
      red: 150_000,
      auto: false,
      started: true,
    },
    {
      agentId: "new",
      reading: { used: 40_000, max: 200_000, level: "ok", capability: "partial", strategy: "fresh" },
      warned: [],
      mode: "normal",
      red: 150_000,
      auto: false,
      started: false,
    },
    null,
  ]);
});

// "started" is only said when Paseo said it: a seen agent is started by definition; an unseen one reports what readAgent did.
test("sessions: started is true for a seen agent, read from readAgent for an unseen one, absent when unknown", async () => {
  const agents = { seen: { ...agent(10_000), started: false }, fresh: { ...agent(null, {}, []), started: false }, old: agent(null, {}, []) };
  const { port } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("seen"));

  const [seen, fresh, old] = await watch.sessions(["seen", "fresh", "old"]);
  assert.equal(seen?.started, true);
  assert.equal(fresh?.started, false);
  assert.equal(old !== null && "started" in old, false);
});

// The agent snapshot's lastUserMessageAt is null until the first user message.
test("paseoPort.readAgent: started comes from lastUserMessageAt", async () => {
  for (const [lastUserMessageAt, started] of [[null, false], ["2026-12-07T06:00:00.000Z", true]] as const) {
    const api = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { lastUserMessageAt, labels: {}, status: "idle", pendingPermissions: [] } }),
          commands: async () => ({ commands: [] }),
        }),
      },
    } as unknown as PluginHandlerContext["paseo"];
    const loop = {} as LoopHandover;
    const port = paseoPort(() => api, async () => ALL_HALF, async () => false, loop);
    assert.equal((await port.readAgent("a"))?.started, started);
  }
});

test("sessions: waits for that agent's in-flight turn end, so a new warning is not missed", async () => {
  const { port } = fakePort({ a: agent(120_000) });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const record = port.record;
  port.record = async (row) => {
    await gate;
    await record(row);
  };
  const watch = createContextWatch(port);
  const turnEnd = watch.onTurnEnded(turn("a"));
  const status = watch.sessions(["a"]);
  release();
  await turnEnd;

  const [result] = await status;
  assert.deepEqual(result?.warned, ["amber"]);
  assert.equal(result?.reading.used, 120_000);
});

const tool = (output: string): Item => ({ type: "tool_call", status: "completed", detail: { type: "shell", output } });

test("live: a seen agent's stored reading, its labels and split inputs from the first turn on", async () => {
  const labels = { "loop-step": "implement", "loop-story": "S11" };
  const agents = { a: agent(20_000, labels) };
  const { port } = fakePort(agents);
  const watch = createContextWatch(port);
  // The first turn's tool output is inside the first reading, so it does not count as tool chars.
  await watch.onTurnEnded(turn("a", [user, tool("x".repeat(400)), reply]));

  assert.deepEqual(await watch.live("a"), {
    agentId: "a",
    reading: { used: 20_000, max: 200_000, level: "ok", capability: "full", strategy: "native" },
    labels,
    split: { system: 20_000, toolChars: 0 },
  });

  agents.a = agent(30_000, labels);
  await watch.onTurnEnded(
    turn("a", [user, tool("x".repeat(400)), reply, user, tool("y".repeat(100)), tool("z".repeat(50)), reply]),
  );
  agents.a = agent(35_000, labels);
  await watch.onTurnEnded(
    turn("a", [user, tool("x".repeat(400)), reply, user, tool("y".repeat(100)), tool("z".repeat(50)), reply, user, tool("w".repeat(10))]),
  );
  // The stored reading is from the last turn end, not a fresh read.
  agents.a = agent(90_000, labels);

  const live = await watch.live("a");
  assert.equal(live?.reading.used, 35_000);
  assert.deepEqual(live?.split, { system: 20_000, toolChars: 160 });
});

test("live: split goes null after a compaction and stays null", async () => {
  const agents = { a: agent(120_000) };
  const { port } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a", [user, reply]));
  agents.a = agent(30_000);
  await watch.onTurnEnded(turn("a", [user, reply, user, compacted]));
  assert.equal((await watch.live("a"))?.split, null);

  agents.a = agent(40_000);
  await watch.onTurnEnded(turn("a", [user, reply, user, compacted, user, tool("x"), reply]));
  assert.equal((await watch.live("a"))?.split, null);
});

test("live: split is null when the watch first sees a session after its first turn", async () => {
  const agents = { a: agent(50_000) };
  const { port } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a", [user, reply, user, reply]));
  agents.a = agent(55_000);
  await watch.onTurnEnded(turn("a", [user, reply, user, reply, user, tool("x"), reply]));

  assert.equal((await watch.live("a"))?.split, null);
});

test("live: an unseen agent is read now with a null split; a gone one is null", async () => {
  const agents: Record<string, WatchAgent> = { a: agent(40_000), new: agent(40_000, { "loop-step": "plan" }, []) };
  const { port } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a", [user, reply]));
  delete agents.a;

  assert.deepEqual(await watch.live("new"), {
    agentId: "new",
    reading: { used: 40_000, max: 200_000, level: "ok", capability: "partial", strategy: "fresh" },
    labels: { "loop-step": "plan" },
    split: null,
  });
  assert.equal(await watch.live("a"), null);
  assert.equal(await watch.live("gone"), null);
});

test("live: split goes null when the timeline is replaced by a shorter one", async () => {
  const agents = { a: agent(20_000) };
  const { port } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a", [user, reply]));
  agents.a = agent(25_000);
  await watch.onTurnEnded(turn("a", [user]));

  assert.equal((await watch.live("a"))?.split, null);
});

const readOf = (filePath: string, content: string): Item => ({
  type: "tool_call",
  status: "completed",
  detail: { type: "read", filePath, content },
});
const editOf = (filePath: string): Item => ({
  type: "tool_call",
  status: "completed",
  detail: { type: "edit", filePath, newString: "x" },
});

test("explore: a loop agent's count runs across turns, then freezes at its first code edit", async () => {
  const agents = { a: agent(20_000, { "loop-step": "implement" }) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  const first = [user, readOf("a.ts", "12345")];
  await watch.onTurnEnded(turn("a", first));
  const second = [...first, readOf("b.ts", "123"), editOf("src/b.ts")];
  await watch.onTurnEnded(turn("a", second));
  await watch.onTurnEnded(turn("a", [...second, readOf("c.ts", "1234567890")]));

  assert.deepEqual(
    rows.filter((r) => r.event === "turn").map((r) => r.explore),
    [
      { reads: 1, searches: 0, files: 1, chars: 5, edited: false },
      { reads: 2, searches: 0, files: 2, chars: 8, edited: true },
      { reads: 2, searches: 0, files: 2, chars: 8, edited: true },
    ],
  );
});

test("explore: an agent without a loop-step label has no explore field, and neither do other events", async () => {
  const agents = { a: agent(120_000), b: agent(120_000, { "loop-step": "plan" }) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a", [user, readOf("a.ts", "x")]));
  await watch.onTurnEnded(turn("b", [user, readOf("a.ts", "x")]));

  assert.equal("explore" in rows.find((r) => r.agentId === "a" && r.event === "turn")!, false);
  assert.deepEqual(
    rows.filter((r) => r.agentId === "b").map((r) => [r.event, "explore" in r]),
    [
      ["turn", true],
      ["warning", false],
    ],
  );
});

test("explore: a replay agent's turn rows are counted by its replay-step label while step stays null", async () => {
  const agents = { a: agent(20_000, { "replay-step": "review" }) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a", [user, readOf("a.ts", "12345")]));

  const turns = rows.filter((r) => r.event === "turn");
  assert.equal(turns[0].step, null);
  assert.deepEqual(turns[0].explore, { reads: 1, searches: 0, files: 1, chars: 5, edited: false });
});

test("explore: first sight mid-session records null from then on", async () => {
  const agents = { a: agent(20_000, { "loop-step": "implement" }) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  const seen = [user, readOf("a.ts", "x"), reply, user, readOf("b.ts", "y")];
  await watch.onTurnEnded(turn("a", seen));
  await watch.onTurnEnded(turn("a", [...seen, readOf("c.ts", "z")]));

  assert.deepEqual(
    rows.filter((r) => r.event === "turn").map((r) => r.explore),
    [null, null],
  );
});

test("explore: a timeline replaced by a shorter one records null from then on", async () => {
  const agents = { a: agent(20_000, { "loop-step": "implement" }) };
  const { port, rows } = fakePort(agents);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a", [user, readOf("a.ts", "x"), readOf("b.ts", "y")]));
  await watch.onTurnEnded(turn("a", [user]));
  await watch.onTurnEnded(turn("a", [user, readOf("c.ts", "z")]));

  assert.deepEqual(
    rows.filter((r) => r.event === "turn").map((r) => r.explore),
    [{ reads: 2, searches: 0, files: 2, chars: 2, edited: false }, null, null],
  );
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const AUTO = [["a1", "/compact Keep: .harness/state.md, files changed this session, failing tests and their output."]];

test("auto-compact: a red turn end sends /compact with the keep-list once", async () => {
  const { port, sent } = fakePort({ a1: agent(160_000) }, true, ALL_COMPACT);
  await createContextWatch(port).onTurnEnded(turn("a1", [user, reply]));
  assert.deepEqual(sent, AUTO);
});

test("auto-compact: mode compact sends /compact, mode fresh starts fresh even with /compact", async () => {
  const compact = fakePort({ a1: agent(160_000) }, true, ALL_COMPACT);
  await createContextWatch(compact.port).onTurnEnded(turn("a1", [user, reply]));
  await settle();
  assert.deepEqual(compact.sent, AUTO);
  assert.deepEqual(compact.fresh, []);

  const freshMode = fakePort({ a1: agent(160_000) }, true);
  await createContextWatch(freshMode.port).onTurnEnded(turn("a1", [user, reply]));
  await settle();
  assert.deepEqual(freshMode.sent, []);
  assert.deepEqual(freshMode.fresh, ["handoff a1", "create a1", "archive a1"]);
});

test("auto-compact: a second red turn sends nothing", async () => {
  const { port, sent } = fakePort({ a1: agent(160_000) }, true, ALL_COMPACT);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  await watch.onTurnEnded(turn("a1", [user, reply, user, reply]));
  assert.equal(sent.length, 1);
});

test("auto-compact: after a compaction, a red turn sends again", async () => {
  const agents = { a1: agent(160_000) };
  const { port, sent } = fakePort(agents, true, ALL_COMPACT);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  agents.a1 = agent(30_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted]));
  agents.a1 = agent(160_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted, user, reply]));
  assert.equal(sent.length, 2);
});

test("auto-compact: the turn end that records a compaction does not compact again, even if still red", async () => {
  const agents = { a1: agent(160_000) };
  const { port, sent } = fakePort(agents, true, ALL_COMPACT);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted]));
  assert.equal(sent.length, 1);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted, user, reply]));
  assert.equal(sent.length, 2);
});

test("auto-compact: nothing is sent for amber, a running agent, a pending permission, a loop label, a failed or canceled turn or the setting off", async () => {
  const cases: [string, WatchAgent, boolean, TurnEnded["outcome"]?][] = [
    ["amber", agent(120_000), true],
    ["running", agent(160_000, {}, ["compact"], null, null, { running: true }), true],
    ["permission", agent(160_000, {}, ["compact"], null, null, { pendingPermissions: true }), true],
    ["replay-step", agent(160_000, { "replay-step": "implement" }), true],
    ["failed", agent(160_000), true, { kind: "failed", error: { message: "boom" } }],
    ["canceled", agent(160_000), true, { kind: "canceled", reason: "x" }],
    ["setting off", agent(160_000), false],
  ];
  for (const [name, a, on, outcome] of cases) {
    const { port, sent } = fakePort({ a1: a }, on);
    await createContextWatch(port).onTurnEnded(turn("a1", [user, reply], { outcome }));
    assert.deepEqual(sent, [], name);
  }
});

test("auto-compact: a loop agent acts in its step's mode, only while stepActive; a replay agent never does", async () => {
  const config: ContextConfig = { ...ALL_HALF, implement: COMPACT, plan: HALF };

  const live = fakePort({ a1: agent(160_000, { "loop-step": "implement" }) }, true, config);
  await createContextWatch(live.port).onTurnEnded(turn("a1", [user, reply]));
  assert.deepEqual(live.sent, [["a1", `${AUTO[0]?.[1].slice(0, -1)}, step implement.`]]);
  assert.deepEqual(live.step.calls, ["a1"]);

  const done = fakePort({ a1: agent(160_000, { "loop-step": "implement" }) }, true, config);
  done.step.active = false;
  await createContextWatch(done.port).onTurnEnded(turn("a1", [user, reply]));
  await settle();
  assert.deepEqual(done.sent, []);
  assert.deepEqual(done.fresh, []);

  const plan = fakePort({ a1: agent(160_000, { "loop-step": "plan" }) }, true, config);
  await createContextWatch(plan.port).onTurnEnded(turn("a1", [user, reply]));
  await settle();
  assert.deepEqual(plan.sent, []);
  assert.deepEqual(plan.fresh, ["handoff a1", "create a1", "archive a1"]);

  const replay = fakePort({ a1: agent(160_000, { "replay-step": "implement" }) }, true, config);
  await createContextWatch(replay.port).onTurnEnded(turn("a1", [user, reply]));
  await settle();
  assert.deepEqual(replay.sent, []);
  assert.deepEqual(replay.fresh, []);
  assert.deepEqual(replay.step.calls, []);
});

test("auto-compact: stepActive is not asked for a plain session or a loop agent that would not fire", async () => {
  const plain = fakePort({ a1: agent(160_000) }, true);
  await createContextWatch(plain.port).onTurnEnded(turn("a1", [user, reply]));
  const amber = fakePort({ a1: agent(120_000, { "loop-step": "implement" }) }, true);
  await createContextWatch(amber.port).onTurnEnded(turn("a1", [user, reply]));
  assert.deepEqual([...plain.step.calls, ...amber.step.calls], []);
});

test("auto-compact: a session on Ignore sends nothing", async () => {
  const { port, sent } = fakePort({ a1: agent(120_000) }, true);
  const watch = createContextWatch(port);
  await watch.act({ agentId: "a1", action: "ignore" });
  await watch.onTurnEnded(turn("a1", [user, reply]));
  assert.deepEqual(sent, []);
});

test("auto-compact: a red session without /compact starts fresh, not awaited by the turn end or sessions()", async () => {
  const agents: Record<string, WatchAgent> = { a1: agent(160_000, {}, []) };
  const { port, rows, sent, fresh, holdHandoff } = fakePort(agents, true);
  let release = () => {};
  holdHandoff(new Promise<void>((resolve) => (release = resolve)));
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  // The turn end's rows are written and the held handoff blocks neither it nor a status read.
  assert.deepEqual(rows.map((r) => r.event), ["turn", "warning"]);
  assert.equal((await watch.sessions(["a1"]))[0]?.agentId, "a1");
  await settle();
  assert.deepEqual(fresh, ["handoff a1"]);
  assert.deepEqual(sent, []);
  release();
  await settle();
  assert.deepEqual(fresh, ["handoff a1", "create a1", "archive a1"]);
});

test("auto-compact: the new session's compact.fresh row has trigger auto, a pill fresh's has none", async () => {
  for (const auto of [true, false]) {
    const agents: Record<string, WatchAgent> = { a1: agent(160_000, {}, []) };
    const { port, rows } = fakePort(agents, auto);
    const watch = createContextWatch(port);
    if (auto) {
      await watch.onTurnEnded(turn("a1", [user, reply]));
      await settle();
    } else {
      await watch.act({ agentId: "a1", action: "compact" });
    }
    agents.f1 = agent(20_000, { "context-from": "a1" }, []);
    await watch.onTurnEnded(turn("f1", [user, reply]));
    const row = rows.find((r) => r.event === "compact.fresh");
    assert.equal(row?.preTokens, 160_000);
    assert.equal(row?.trigger, auto ? "auto" : undefined);
  }
});

test("act compact: a /compact agent with a fresh-mode policy still gets /compact and starts nothing fresh", async () => {
  const { port, sent, fresh } = fakePort({ a1: agent(120_000) }, false, ALL_HALF);
  const result = await createContextWatch(port).act({ agentId: "a1", action: "compact" });
  assert.deepEqual(result, { ok: true, error: null, agentId: "a1" });
  assert.deepEqual(sent, AUTO);
  assert.deepEqual(fresh, []);
});

test("fallback: mode compact without /compact records fallback fresh on the new session's compact.fresh row", async () => {
  const agents: Record<string, WatchAgent> = { a1: agent(160_000, {}, []) };
  const { port, rows } = fakePort(agents, true, ALL_COMPACT);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  await settle();
  agents.f1 = agent(20_000, { "context-from": "a1" }, []);
  await watch.onTurnEnded(turn("f1", [user, reply]));
  const row = rows.find((r) => r.event === "compact.fresh");
  assert.equal(row?.fallback, "fresh");
  assert.equal(row?.trigger, "auto");
});

test("fallback: a pill Compact without /compact is tagged fallback fresh, no trigger; Start fresh is not", async () => {
  const cases: [string, ContextConfig, ContextAction, "fresh" | undefined][] = [
    ["pill compact, mode compact", ALL_COMPACT, "compact", "fresh"],
    ["pill compact, mode fresh", ALL_HALF, "compact", "fresh"],
    ["start fresh, mode compact", ALL_COMPACT, "fresh", undefined],
  ];
  for (const [name, config, action, fallback] of cases) {
    const agents: Record<string, WatchAgent> = { a1: agent(160_000, {}, []) };
    const { port, rows } = fakePort(agents, false, config);
    const watch = createContextWatch(port);
    await watch.act({ agentId: "a1", action });
    agents.f1 = agent(20_000, { "context-from": "a1" }, []);
    await watch.onTurnEnded(turn("f1", [user, reply]));
    const row = rows.find((r) => r.event === "compact.fresh");
    assert.equal(row?.fallback, fallback, name);
    assert.equal(row?.trigger, undefined, name);
  }
});

test("fallback: a mode fresh auto row has no fallback", async () => {
  const agents: Record<string, WatchAgent> = { a1: agent(160_000) };
  const { port, rows } = fakePort(agents, true);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  await settle();
  agents.f1 = agent(20_000, { "context-from": "a1" });
  await watch.onTurnEnded(turn("f1", [user, reply]));
  const row = rows.find((r) => r.event === "compact.fresh");
  assert.equal(row?.trigger, "auto");
  assert.equal(row?.fallback, undefined);
});

test("auto-compact: the next compact.native row has trigger auto, once; a manual Compact's has none", async () => {
  const agents = { a1: agent(160_000) };
  const { port, rows } = fakePort(agents, true, ALL_COMPACT);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  agents.a1 = agent(30_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted]));
  // A later manual Compact on the same session.
  agents.a1 = agent(120_000);
  await watch.act({ agentId: "a1", action: "compact" });
  agents.a1 = agent(30_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted, user, reply, user, compacted]));
  const natives = rows.filter((r) => r.event === "compact.native");
  assert.deepEqual(natives.map((r) => r.trigger), ["auto", undefined]);
});

test("skip-auto: stops the next red compact, survives a compaction and writes a skip-auto row", async () => {
  const agents = { a1: agent(120_000) };
  const { port, rows, sent } = fakePort(agents, true);
  const watch = createContextWatch(port);
  assert.deepEqual(await watch.act({ agentId: "a1", action: "skip-auto" }), { ok: true, error: null, agentId: "a1" });
  assert.equal(rows.filter((r) => r.event === "skip-auto").length, 1);
  agents.a1 = agent(160_000);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  assert.deepEqual(sent, []);
  // A compaction re-arms warnings and the auto latch, but not the skip.
  agents.a1 = agent(30_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted]));
  agents.a1 = agent(160_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted, user, reply]));
  assert.deepEqual(sent, []);
  assert.equal(rows.filter((r) => r.event === "warning" && r.level === "red").length, 2);
});

test("sessions: auto is true normally and for a loop agent, false when skipped, on Ignore, for a replay agent or with the setting off", async () => {
  const cases: [string, WatchAgent, boolean, ContextAction?][] = [
    ["normal", agent(50_000), true],
    ["skipped", agent(50_000), true, "skip-auto"],
    ["ignore", agent(50_000), true, "ignore"],
    ["loop", agent(50_000, { "loop-step": "implement" }), true],
    ["replay", agent(50_000, { "replay-step": "implement" }), true],
    ["setting off", agent(50_000), false],
  ];
  for (const [name, a, on, action] of cases) {
    const { port } = fakePort({ a1: a }, on);
    const watch = createContextWatch(port);
    if (action) await watch.act({ agentId: "a1", action });
    assert.equal((await watch.sessions(["a1"]))[0]?.auto, name === "normal" || name === "loop", name);
    await watch.onTurnEnded(turn("a1", [user, reply]));
    assert.equal((await watch.sessions(["a1"]))[0]?.auto, name === "normal" || name === "loop", `${name} after a turn`);
  }
});

test("auto-compact: a /compact send that throws clears the auto mark, so a later manual compact has no trigger", async () => {
  const agents = { a1: agent(160_000) };
  const { port, rows } = fakePort(agents, true, ALL_COMPACT);
  const send = port.send;
  port.send = async () => {
    throw new Error("down");
  };
  const watch = createContextWatch(port);
  await assert.rejects(watch.onTurnEnded(turn("a1", [user, reply])));
  port.send = send;
  agents.a1 = agent(30_000);
  await watch.onTurnEnded(turn("a1", [user, reply, user, compacted]));
  assert.equal(rows.find((r) => r.event === "compact.native")?.trigger, undefined);
});

test("auto-compact: a fresh auto compact that fails is logged and not retried on the next red turn", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const agents: Record<string, WatchAgent> = { a1: agent(160_000, {}, []) };
  const { port, fresh } = fakePort(agents, true);
  port.fresh.create = async () => {
    throw new Error("no workspace");
  };
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("a1", [user, reply]));
  await settle();
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /auto-compact of a1 failed: no workspace/);
  await watch.onTurnEnded(turn("a1", [user, reply, user, reply]));
  await settle();
  assert.deepEqual(fresh, ["handoff a1"]);
});

test("a plan and an implement session at the same usage get their own step's level and red", async () => {
  const config: ContextConfig = {
    ...ALL_HALF,
    plan: { warn: 30, act: 40, mode: "fresh" },
    implement: { warn: 70, act: 85, mode: "compact" },
  };
  const { port, rows } = fakePort(
    {
      p1: agent(90_000, { "loop-step": "plan" }),
      i1: agent(90_000, { "loop-step": "implement" }),
      n1: agent(90_000),
    },
    false,
    config,
  );
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("p1"));
  await watch.onTurnEnded(turn("i1"));
  const statuses = await watch.sessions(["p1", "i1", "n1"]);
  assert.deepEqual(
    statuses.map((status) => [status?.reading.level, status?.red]),
    [
      ["red", 80_000],
      ["ok", 170_000],
      ["ok", 150_000],
    ],
  );
  assert.deepEqual(rows.filter((row) => row.event === "warning").map((row) => [row.agentId, row.level]), [["p1", "red"]]);
  assert.equal((await watch.live("p1"))?.reading.level, "red");
  assert.equal((await watch.live("i1"))?.reading.level, "ok");
});

test("onTurnEnded: a factory seat's row names its mission, role and slice; a manager's comes from the factory's list", async () => {
  // Arrange: a labeled seat with no loop story, and an unlabeled manager the lookup knows
  const seat = agent(10_000, { seat: "reviewer", "factory-mission": "m1", "factory-slice": "s1" });
  const manager = { ...agent(20_000), tokens: { input: 900, cached: 100, output: 50 } };
  const { port, rows } = fakePort({ a1: seat, a2: manager });
  port.attribute = (id) => (id === "a2" ? { role: "manager", mission: "m1" } : null);
  const watch = createContextWatch(port);
  // Act
  await watch.onTurnEnded(turn("a1"));
  await watch.onTurnEnded(turn("a2"));
  // Assert: the seat from its labels, the manager from the lookup, with its tokens
  assert.deepEqual([rows[0]?.story, rows[0]?.mission, rows[0]?.role], ["s1", "m1", "reviewer"]);
  assert.deepEqual([rows[1]?.story, rows[1]?.mission, rows[1]?.role, rows[1]?.tokens], [null, "m1", "manager", { input: 900, cached: 100, output: 50 }]);
});

// A session on a 1M window, so a manager's 100k cap sits well under the 75% act.
function wide(used: number, labels: Record<string, string> = {}, commands = ["compact"]): WatchAgent {
  return { ...agent(used, labels, commands), usage: { contextWindowUsedTokens: used, contextWindowMaxTokens: 1_000_000 } };
}

const MANAGER = { kind: "factory-manager" };

test("manager: a labelled manager over 100k compacts in place, even with fresh mode and the setting off", async () => {
  const { port, sent, fresh } = fakePort({ m1: wide(310_000, MANAGER) }, false, ALL_HALF);
  await createContextWatch(port).onTurnEnded(turn("m1", [user, reply]));
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "m1");
  assert.match(sent[0][1], /^\/compact/);
  assert.deepEqual(fresh, []);
});

test("manager: under 100k, and a plain session at 310k of 1M, send nothing", async () => {
  const { port, sent, fresh } = fakePort({ m1: wide(90_000, MANAGER), p1: wide(310_000) }, true, ALL_COMPACT);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("m1", [user, reply]));
  await watch.onTurnEnded(turn("p1", [user, reply]));
  await settle();
  assert.deepEqual(sent, []);
  assert.deepEqual(fresh, []);
});

test("manager: one named in the factory's manager list counts, labels or not", async () => {
  const { port, sent } = fakePort({ m2: wide(310_000) }, false, ALL_HALF);
  port.attribute = (id) => (id === "m2" ? { role: "manager", mission: null } : null);
  await createContextWatch(port).onTurnEnded(turn("m2", [user, reply]));
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "m2");
});

test("manager: never started fresh or archived, by the pill or by a session without /compact", async () => {
  const { port, fresh, sent } = fakePort({ m1: wide(310_000, MANAGER), m3: wide(310_000, MANAGER, ["review"]) }, true, ALL_HALF);
  const watch = createContextWatch(port);
  const refused = { ok: false, error: MANAGER_STAYS, agentId: null };
  assert.deepEqual(await watch.act({ agentId: "m1", action: "fresh" }), refused);
  assert.deepEqual(await watch.act({ agentId: "m3", action: "compact" }), refused);
  await watch.onTurnEnded(turn("m3", [user, reply]));
  await settle();
  assert.deepEqual(fresh, []);
  assert.deepEqual(sent, []);
});

test("manager: sessions() shows the 100k red line and auto on, whatever the setting", async () => {
  const { port } = fakePort({ m1: wide(90_000, MANAGER) }, false, ALL_HALF);
  const [status] = await createContextWatch(port).sessions(["m1"]);
  assert.equal(status?.red, 100_000);
  assert.equal(status?.auto, true);
});
