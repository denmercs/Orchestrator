import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextConfig } from "../shared/context";
import type { TelemetryRow } from "./context-telemetry";
import { createContextWatch, type TurnEnded, type WatchAgent, type WatchPort } from "./context-watch";

const HALF: ContextConfig["default"] = { warn: 50, act: 75, mode: "fresh" };
const CONFIG: ContextConfig = { default: HALF, plan: HALF, implement: HALF, review: HALF, autoCompact: false };

function reviewAgent(labels: Record<string, string>): WatchAgent {
  return {
    usage: { contextWindowUsedTokens: 40_000, contextWindowMaxTokens: 200_000 },
    commands: [{ name: "compact" }],
    labels,
    model: null,
    costUsd: null,
    running: false,
    pendingPermissions: false,
  };
}

test("onTurnEnded: a loop-second review agent's rows carry second: true with step review; a normal review's don't", async () => {
  const agents: Record<string, WatchAgent> = {
    s1: reviewAgent({ "loop-step": "review", "loop-second": "1", "loop-story": "S2" }),
    r1: reviewAgent({ "loop-step": "review", "loop-story": "S2" }),
  };
  const rows: TelemetryRow[] = [];
  const port: WatchPort = {
    readAgent: async (id) => agents[id] ?? null,
    send: async () => undefined,
    record: async (row) => {
      rows.push(row);
    },
    policy: async () => CONFIG,
    autoCompact: async () => false,
    now: () => "2026-10-07T12:00:00.000Z",
    fresh: {
      session: async () => null,
      handoff: async () => undefined,
      create: async () => "f1",
      archive: async () => undefined,
      loopPrompt: async () => null,
      handOver: async () => undefined,
    },
    stepActive: async () => true,
  };
  const turn = (id: string): TurnEnded => ({ agent: { id, provider: "claude" }, timeline: [], turnId: null, outcome: { kind: "completed" } });
  const watch = createContextWatch(port);
  await watch.onTurnEnded(turn("s1"));
  await watch.onTurnEnded(turn("r1"));

  const second = rows.find((r) => r.agentId === "s1");
  const first = rows.find((r) => r.agentId === "r1");
  assert.equal(second?.step, "review");
  assert.equal(second?.second, true);
  assert.equal(first?.step, "review");
  assert.equal("second" in (first ?? {}), false);
});
