import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ContextConfig } from "../shared/context";
import { createContextWatch, type TurnEnded, type WatchAgent, type WatchPort } from "./context-watch";
import { TUNING_FILE } from "./tuning";

// The host acts at 85% (170k of the 200k window); a repo can tune the Implement step down to 75% (150k).
const STEP: ContextConfig["default"] = { warn: 60, act: 85, mode: "compact" };
const HOST: ContextConfig = { default: STEP, plan: STEP, implement: STEP, review: STEP, autoCompact: true };
const AT_80_PERCENT = 160_000;

function repoTuning(content?: string): string {
  const root = mkdtempSync(join(tmpdir(), "context-tuning-"));
  if (content !== undefined) {
    mkdirSync(dirname(join(root, TUNING_FILE)), { recursive: true });
    writeFileSync(join(root, TUNING_FILE), content);
  }
  return root;
}

const TUNES_75 = JSON.stringify({ settings: { "contextAct.implement": { default: 85, value: 75, history: [] } } });

function agent(labels: Record<string, string>): WatchAgent {
  return {
    usage: { contextWindowUsedTokens: AT_80_PERCENT, contextWindowMaxTokens: 200_000 },
    commands: [{ name: "compact" }],
    labels,
    model: null,
    costUsd: null,
    running: false,
    pendingPermissions: false,
  };
}

function watched(agents: Record<string, WatchAgent>) {
  const sent: [string, string][] = [];
  const port: WatchPort = {
    readAgent: async (id) => agents[id] ?? null,
    send: async (id, text) => {
      sent.push([id, text]);
    },
    record: async () => undefined,
    policy: async () => HOST,
    autoCompact: async () => true,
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
  return { watch: createContextWatch(port), sent };
}

function turn(id: string): TurnEnded {
  const timeline: TurnEnded["timeline"] = [{ type: "user_message" }, { type: "assistant_message" }];
  return { agent: { id, provider: "claude" }, timeline, turnId: null, outcome: { kind: "completed" } };
}

function loopLabels(root: string): Record<string, string> {
  return { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": "implement", "loop-round": "1" };
}

const COMPACT_SENT = [["a1", "/compact Keep: .harness/state.md, files changed this session, failing tests and their output, step implement, story S1."]];

test("a loop Implement agent whose repo tunes contextAct.implement 75 compacts at 80%, where the host would not", async () => {
  // Arrange: 80% is under the host's 85% act line, over the tuned 75%.
  const { watch, sent } = watched({ a1: agent(loopLabels(repoTuning(TUNES_75))) });

  await watch.onTurnEnded(turn("a1"));

  assert.deepEqual(sent, COMPACT_SENT);
  const [status] = await watch.sessions(["a1"]);
  assert.equal(status?.red, 150_000);
});

test("a loop-arm: holdout agent keeps the host act % even when its repo tunes contextAct", async () => {
  // Arrange: the same tuned repo as above, but the story is in the holdout arm.
  const labels = { ...loopLabels(repoTuning(TUNES_75)), "loop-arm": "holdout" };
  const { watch, sent } = watched({ a1: agent(labels) });

  await watch.onTurnEnded(turn("a1"));

  assert.deepEqual(sent, []);
  const [status] = await watch.sessions(["a1"]);
  assert.equal(status?.red, 170_000);
});

test("a repo with no tuning file keeps the host act %", async () => {
  const { watch, sent } = watched({ a1: agent(loopLabels(repoTuning())) });

  await watch.onTurnEnded(turn("a1"));

  assert.deepEqual(sent, []);
  const [status] = await watch.sessions(["a1"]);
  assert.equal(status?.red, 170_000);
});

test("an agent with no loop-repo label keeps the host act %", async () => {
  const labels = { ...loopLabels(repoTuning(TUNES_75)) } as Record<string, string>;
  delete labels["loop-repo"];
  const { watch, sent } = watched({ a1: agent(labels) });

  await watch.onTurnEnded(turn("a1"));

  assert.deepEqual(sent, []);
  const [status] = await watch.sessions(["a1"]);
  assert.equal(status?.red, 170_000);
});

test("the tuned act % only applies to its own step", async () => {
  const labels = { ...loopLabels(repoTuning(TUNES_75)), "loop-step": "review" };
  const { watch, sent } = watched({ a1: agent(labels) });

  await watch.onTurnEnded(turn("a1"));

  assert.deepEqual(sent, []);
  const [status] = await watch.sessions(["a1"]);
  assert.equal(status?.red, 170_000);
});
