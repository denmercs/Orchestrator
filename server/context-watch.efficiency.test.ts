import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextConfig } from "../shared/context";
import type { TelemetryRow } from "./context-telemetry";
import { attribution, createContextWatch, MANAGER_STAYS, type TurnEnded, type WatchAgent, type WatchPort } from "./context-watch";

const HALF: ContextConfig["default"] = { warn: 50, act: 75, mode: "fresh" };
const ALL_HALF: ContextConfig = { default: HALF, plan: HALF, implement: HALF, review: HALF, autoCompact: true };

function makeWatch(agents: Record<string, WatchAgent>) {
  const rows: TelemetryRow[] = [];
  const sent: [string, string][] = [];
  const fresh: string[] = [];
  const port: WatchPort = {
    readAgent: async (id) => agents[id] ?? null,
    send: async (id, text) => void sent.push([id, text]),
    record: async (row) => void rows.push(row),
    policy: async () => ALL_HALF,
    autoCompact: async () => false,
    now: () => "2026-12-20T00:00:00.000Z",
    fresh: {
      session: async () => null,
      handoff: async (id) => void fresh.push(`handoff ${id}`),
      create: async () => "f1",
      archive: async (id) => void fresh.push(`archive ${id}`),
      loopPrompt: async () => null,
      handOver: async () => undefined,
    },
    stepActive: async () => true,
  };
  return { port, rows, sent, fresh };
}

function wide(used: number, labels: Record<string, string>, commands = ["compact"]): WatchAgent {
  return {
    usage: { contextWindowUsedTokens: used, contextWindowMaxTokens: 1_000_000 },
    commands: commands.map((name) => ({ name })),
    labels,
    model: null,
    costUsd: null,
    running: false,
    pendingPermissions: false,
  };
}

const turn = (id: string): TurnEnded => ({
  agent: { id, provider: "antigravity" },
  turnId: null,
  outcome: { kind: "completed" },
  timeline: [{ type: "user_message" }, { type: "assistant_message" }],
});

test("supervisor: labelled or listed supervisor compacts in place at 100k and is never started fresh", async () => {
  const { port, sent, fresh } = makeWatch({
    s1: wide(110_000, { kind: "factory-supervisor" }),
    s2: wide(110_000, {}),
  });
  port.attribute = (id) => (id === "s2" ? { role: "supervisor", mission: "m1" } : null);
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("s1"));
  await watch.onTurnEnded(turn("s2"));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map(([id]) => id), ["s1", "s2"]);
  assert.match(sent[0][1], /^\/compact/);
  assert.deepEqual(await watch.act({ agentId: "s1", action: "fresh" }), { ok: false, error: MANAGER_STAYS, agentId: null });
  assert.deepEqual(fresh, []);
});

test("attribution and recorded telemetry rows fall back to legacy mission and slice labels", async () => {
  assert.deepEqual(attribution({ mission: "quickpress-rea", seat: "qa" }, null), { mission: "quickpress-rea", role: "qa" });
  const { port, rows } = makeWatch({
    q1: wide(20_000, { kind: "factory-seat", seat: "qa", mission: "quickpress-rea", slice: "s1" }),
  });
  port.attribute = () => ({ role: "manager", mission: "wrong" });
  await createContextWatch(port).onTurnEnded(turn("q1"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mission, "quickpress-rea");
  assert.equal(rows[0].story, "s1");
  assert.equal(rows[0].role, "qa");
});

test("supervisor-titled unlabeled session auto-compacts in place at 100k, refuses fresh, and logs role supervisor", async () => {
  const title = "You are the supervisor for quickpress. Can you open up a manager";
  const { port, rows, sent, fresh } = makeWatch({
    t1: { ...wide(110_000, {}), title },
  });
  const watch = createContextWatch(port);
  const [before] = await watch.sessions(["t1"]);
  assert.equal(before?.red, 100_000);
  assert.equal(before?.auto, true);
  await watch.onTurnEnded(turn("t1"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "t1");
  assert.match(sent[0][1], /^\/compact/);
  assert.equal(rows[0]?.role, "supervisor");
  assert.deepEqual(await watch.act({ agentId: "t1", action: "fresh" }), { ok: false, error: MANAGER_STAYS, agentId: null });
  assert.deepEqual(fresh, []);
});
