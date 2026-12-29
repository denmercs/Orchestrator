import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AgentCreateConfig } from "../shared/agent-runner";
import type { ContextConfig } from "../shared/context";
import type { TelemetryRow } from "./context-telemetry";
import { createContextWatch, type TurnEnded, type WatchPort } from "./context-watch";
import { createMemoryReplay, type ReplayPorts } from "./memory-replay";
import type { CorpusRow } from "./replay";
import { lastTurn } from "./replay-start";
import { fetchTimeline, withTimeline } from "./turn-timeline";

// The acceptance check for S21: a replay agent's turn ends with the empty timeline the Paseo daemon sends,
// and the replay's result row still carries the exploration the agent really did.

type Paseo = PluginHandlerContext["paseo"];

const row: CorpusRow = {
  initiative: "agent-memory",
  story: "S7",
  title: "Replay past Reviews",
  body: "## Acceptance\n- a judge marks each finding",
  round: 1,
  kind: "failed",
  commit: "abc123",
  base: "base000",
  asOf: "2026-05-01T00:00:00Z",
  findings: ["missing test for parse"],
  plan: "- parse the corpus",
  cycles: "- [x] Cycle 1 — corpus: do it",
};

const HALF: ContextConfig["default"] = { warn: 50, act: 75, mode: "fresh" };
const POLICY: ContextConfig = { default: HALF, plan: HALF, implement: HALF, review: HALF, autoCompact: false };

const tool = (detail: Record<string, unknown>) => ({ item: { type: "tool_call", status: "completed", detail } });
// What Paseo holds for the agent: a prompt, two reads of different files, one search, then a code edit.
const TIMELINE = [
  { item: { type: "user_message", text: "review it" } },
  tool({ type: "read", filePath: "src/a.ts", content: "12345" }),
  tool({ type: "read", filePath: "src/b.ts", content: "123" }),
  tool({ type: "search", filePaths: ["src/a.ts"], content: "1234567" }),
  tool({ type: "edit", filePath: "src/a.ts", newString: "x" }),
];

test("a replay row carries the agent's real exploration when the turn end arrives with an empty timeline", async () => {
  // Arrange: a fake Paseo that serves the agent's timeline, a real context watch writing to a list, and the replay runner.
  const paseo = {
    agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: TIMELINE, startCursor: null, hasOlder: false, error: null }) } }) },
  } as unknown as Paseo;
  const telemetry: TelemetryRow[] = [];
  const watchPort: WatchPort = {
    readAgent: async () => ({
      usage: { contextWindowUsedTokens: 20_000, contextWindowMaxTokens: 200_000 },
      commands: [],
      labels: { "replay-step": "review" },
      model: null,
      costUsd: 0.1,
      running: false,
      pendingPermissions: false,
    }),
    send: async () => undefined,
    record: async (r) => void telemetry.push(r),
    policy: async () => POLICY,
    autoCompact: async () => false,
    now: () => "2026-05-02T00:00:00Z",
    fresh: { session: async () => null, handoff: async () => undefined, create: async () => "f1", archive: async () => undefined, loopPrompt: async () => null, handOver: async () => undefined },
    stepActive: async () => false,
  };
  const watch = createContextWatch(watchPort);

  const root = mkdtempSync(join(tmpdir(), "replay-explore-"));
  const runDir = join(root, "run1");
  mkdirSync(runDir, { recursive: true });
  const dirs: string[] = [];
  let agents = 0;
  const ports: ReplayPorts = {
    paseo: {
      createWorkspace: async (input) => {
        dirs.push(input.directory);
        return { id: `ws${dirs.length}` };
      },
      createAgent: async () => ({ id: `agent-${++agents}` }),
      archiveWorkspace: async () => undefined,
      cancelAgent: async () => undefined,
    },
    git: {
      addWorktree: async (_root, dir) => void mkdirSync(dir, { recursive: true }),
      removeWorktree: async (_root, dir) => void rmSync(dir, { recursive: true, force: true }),
      changedPaths: async () => [],
    },
    analyze: async () => undefined,
    brief: async () => [],
    judge: async () => ({ matches: [[0, 0]], costUsd: 0 }),
    telemetry: { lastTurn: async (agentId) => lastTurn(agentId, async () => telemetry) },
    agentConfig: async () => ({ provider: "claude", model: "sonnet" }) as unknown as AgentCreateConfig,
    installBrief: async () => undefined,
    // No real timers: the runner's timeout and cap polls never fire in a test.
    timers: { set: () => ({}), clear: () => undefined },
  };
  const replay = createMemoryReplay(ports);
  const [firstArm] = await replay.runRound({ run: "run1", root, runDir }, row);
  assert.equal(firstArm, "agent-1");
  writeFileSync(join(dirs[0], ".harness", "state.md"), "## Status\nreview-failed\n\n## Plan\nx\n\n## Review findings\n- missing test for parse\n\n## Preview\n", "utf8");

  // Act: the daemon's turn end has `timeline: []`; the watch gets it filled, then the runner reads the row.
  const event = { agent: { id: "agent-1", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" }, timeline: [] } as unknown as TurnEnded;
  await watch.onTurnEnded(await withTimeline(event, () => fetchTimeline(paseo, "agent-1")));
  assert.equal(await replay.onTurnEnded({ agentId: "agent-1" }), true);

  // Assert: reads, searches, files and chars are the agent's own, not zeros; the edit outside .harness/ ended the count.
  const [result] = readFileSync(join(runDir, "results.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(result.explore, { reads: 2, searches: 1, files: 2, chars: 5 + 3 + 7, edited: true });
  rmSync(root, { recursive: true, force: true });
});
