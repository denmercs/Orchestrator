import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentCreateConfig } from "../shared/agent-runner";
import { must } from "../shared/must";
import type { ArmSpec, CorpusRow, Experiment } from "./replay";
import { stepPrompt } from "../shared/story-method";
import type { TelemetryRow } from "./context-telemetry";
import { mcpScopeFor } from "./mcp-scope";
import { createMemoryReplay, type ReplayPorts } from "./memory-replay";

const row: CorpusRow = {
  initiative: "agent-memory",
  story: "S7",
  title: "Replay past Reviews",
  body: "## Acceptance\n- a judge marks each finding",
  round: 2,
  kind: "failed",
  commit: "abc123",
  base: "base000",
  asOf: "2026-05-01T00:00:00Z",
  findings: ["missing test for parse", "uses any in the loader"],
  plan: "- parse the corpus\n- write rows",
  cycles: "- [x] Cycle 1 — corpus: do it",
};

const config: AgentCreateConfig = { provider: "claude/sonnet" };

function setup() {
  const root = mkdtempSync(join(tmpdir(), "memory-replay-"));
  const runDir = join(root, "run1");
  mkdirSync(runDir, { recursive: true });
  const calls = {
    analyze: [] as { root: string; opts: Record<string, unknown> }[],
    workspaces: [] as { id: string; title: string; directory: string }[],
    agents: [] as { workspace: string; input: { title: string; config: unknown; prompt: string; labels: Record<string, string> }; scope: string }[],
    archived: [] as string[],
    forgotten: [] as string[],
    removed: [] as string[],
    added: [] as { dir: string; commit: string }[],
    judged: [] as { recorded: string[]; replay: string[] }[],
  };
  const ports: ReplayPorts = {
    paseo: {
      createWorkspace: async (input) => {
        const id = `ws${calls.workspaces.length + 1}`;
        calls.workspaces.push({ id, ...input });
        return { id };
      },
      createAgent: async (workspace, input) => {
        const dir = calls.workspaces.find((w) => w.id === workspace)!.directory;
        calls.agents.push({ workspace, input, scope: mcpScopeFor(dir) });
        return { id: `ag${calls.agents.length}` };
      },
      archiveWorkspace: async (id) => void calls.archived.push(id),
      cancelAgent: async () => undefined,
      forgetProject: async (dir) => void calls.forgotten.push(dir),
    },
    git: {
      addWorktree: async (_root, dir, commit) => {
        mkdirSync(dir, { recursive: true });
        calls.added.push({ dir, commit });
      },
      removeWorktree: async (_root, dir) => {
        rmSync(dir, { recursive: true, force: true });
        calls.removed.push(dir);
      },
      changedPaths: async () => ["server/a.ts"],
    },
    analyze: async (r, opts) => void calls.analyze.push({ root: r, opts: opts as Record<string, unknown> }),
    brief: async (_memoryDir, spec) => (spec.brief ? [`- brief for ${spec.name}`] : []),
    judge: async (recorded, replay) => {
      calls.judged.push({ recorded, replay });
      return { matches: [[0, 0]], costUsd: 0.002 };
    },
    telemetry: {
      lastTurn: async (agentId): Promise<TelemetryRow> => ({
        at: "2026-05-02T00:00:00Z",
        agentId,
        provider: "claude",
        step: null,
        used: 1234,
        max: 200000,
        event: "turn",
        costUsd: 0.5,
        explore: { reads: 3, searches: 1, files: 2, chars: 100, edited: false },
      }),
    },
    agentConfig: async () => config,
    installBrief: async () => undefined,
  };
  return { root, runDir, calls, ports };
}

const reviewState = (findings: string) => `## Status\nreview-failed\n\n## Plan\nx\n\n## Review findings\n${findings}\n\n## Preview\n`;

test("replays one corpus row in three arms and records each on its turn end", async () => {
  const { root, runDir, calls, ports } = setup();
  const replay = createMemoryReplay(ports);
  const ids = await replay.runRound({ run: "run1", root, runDir }, row);

  // Memory is built once, as of the row's date, without the story's own findings, away from the repo's memory.
  assert.equal(calls.analyze.length, 1);
  assert.equal(calls.analyze[0].root, root);
  assert.equal(calls.analyze[0].opts.asOf, row.asOf);
  assert.equal(calls.analyze[0].opts.excludeStory, "S7");
  assert.equal(calls.analyze[0].opts.memoryRoot, join(runDir, "memory", "agent-memory-S7"));

  // Three workspaces at the commit, one per arm.
  assert.equal(calls.workspaces.length, 3);
  assert.equal(calls.added.length, 3);
  assert.ok(calls.added.every((a) => a.commit === "abc123"));
  assert.equal(new Set(calls.added.map((a) => a.dir)).size, 3);

  // state.md is seeded with the recovered Plan and Cycles.
  const state = readFileSync(join(calls.added[0].dir, ".harness", "state.md"), "utf8");
  assert.match(state, /## Plan\n- parse the corpus/);
  assert.match(state, /## Cycles\n- \[x\] Cycle 1/);

  // Three agents with the findings-only Review prompt, labels, and no MCP servers; only `none` has no brief.
  assert.equal(ids.length, 3);
  assert.equal(calls.agents.length, 3);
  const arms = calls.agents.map((a) => a.input.labels["replay-arm"]).sort();
  assert.deepEqual(arms, ["facts", "facts+corrections", "none"]);
  for (const a of calls.agents) {
    assert.equal(a.scope, "none");
    assert.equal(a.input.config, config);
    assert.deepEqual(
      { ...a.input.labels, "replay-arm": "" },
      {
        kind: "memory-replay",
        "replay-run": "run1",
        "replay-story": "S7",
        "replay-round": "2",
        "replay-arm": "",
        "replay-step": "review",
      },
    );
    const none = a.input.labels["replay-arm"] === "none";
    assert.equal(a.input.prompt.includes("## Memory brief"), !none);
  }
  const noneAgent = calls.agents.find((a) => a.input.labels["replay-arm"] === "none")!;
  const bare = stepPrompt(
    "review",
    { id: "S7", title: row.title, body: row.body, ticketKey: null, ticketUrl: null, storyFile: null, storiesDir: null, phaseLabel: null, phaseTitle: null, architectureFile: null, initiativeTitle: null, initiativeFile: null, branch: "", base: "base000" },
    { round: 2, plan: row.plan, findingsOnly: true },
  );
  assert.equal(noneAgent.input.prompt, bare);
  for (const a of calls.agents) assert.match(a.input.prompt, /Do not fix anything/);
  assert.ok(noneAgent.input.prompt.includes("a judge marks each finding"), "the Review prompt carries the story body");

  // Turn ends: each agent's worktree holds its findings.
  for (const [i, a] of calls.agents.entries()) {
    const dir = calls.workspaces.find((w) => w.id === a.workspace)!.directory;
    writeFileSync(join(dir, ".harness", "state.md"), reviewState(i === 0 ? "- parse has no test\n- naming nit" : "- parse has no test"), "utf8");
    assert.equal(await replay.onTurnEnded({ agentId: ids[i] }), true);
  }

  const lines = readFileSync(join(runDir, "results.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  const first = lines[0];
  assert.equal(first.story, "S7");
  assert.equal(first.round, 2);
  assert.equal(first.arm, calls.agents[0].input.labels["replay-arm"]);
  assert.deepEqual(first.outcome, { caught: ["missing test for parse"], notCaught: ["uses any in the loader"], new: ["naming nit"] });
  assert.deepEqual(first.explore, { reads: 3, searches: 1, files: 2, chars: 100, edited: false });
  assert.deepEqual(first.tokens, { used: 1234, costUsd: 0.5 });
  assert.equal(first.judgeCostUsd, 0.002);

  // New findings go to a checklist for a human.
  const checklist = readFileSync(join(runDir, "new-findings.md"), "utf8");
  assert.match(checklist, /- \[ \] yes \/ no — agent-memory\/S7 r2 .*: naming nit/);

  // Every workspace is archived and its worktree removed.
  assert.deepEqual([...calls.archived].sort(), ["ws1", "ws2", "ws3"]);
  assert.equal(calls.removed.length, 3);
  assert.deepEqual([...calls.forgotten].sort(), [...calls.removed].sort());
  assert.ok(calls.added.every((a) => !existsSync(a.dir)));
  rmSync(root, { recursive: true, force: true });
});

test("a failed agent start leaks no worktree", async () => {
  const { root, runDir, calls, ports } = setup();
  ports.paseo.createAgent = async () => {
    throw new Error("no agent for you");
  };
  const replay = createMemoryReplay(ports);
  await assert.rejects(replay.runRound({ run: "run1", root, runDir }, row), /no agent for you/);
  assert.equal(calls.removed.length, 3);
  assert.equal(calls.archived.length, 3);
  assert.ok(calls.added.every((a) => !existsSync(a.dir)));
  rmSync(root, { recursive: true, force: true });
});

test("a turn end for an agent it did not start is ignored", async () => {
  const { ports } = setup();
  assert.equal(await createMemoryReplay(ports).onTurnEnded({ agentId: "stranger" }), false);
});

// ---- Cycle 8: cap, error and cleanup paths ----

function fakeTimers() {
  const scheduled: { id: number; fn: () => void; ms: number; live: boolean }[] = [];
  return {
    scheduled,
    set: (fn: () => void, ms: number) => {
      const t = { id: scheduled.length, fn, ms, live: true };
      scheduled.push(t);
      return t;
    },
    clear: (h: unknown) => {
      (h as { live: boolean }).live = false;
    },
    // Fires the live timer with this delay.
    fire: (ms: number) => scheduled.filter((t) => t.live && t.ms === ms).forEach((t) => {
      t.live = false;
      t.fn();
    }),
  };
}

const control: CorpusRow = { ...row, story: "S8", round: 1, kind: "control", findings: [] };
const emptyOutcome = { caught: [], notCaught: [], new: [] };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const rowsOf = (runDir: string) =>
  readFileSync(join(runDir, "results.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

function withCaps(ports: ReplayPorts) {
  const cancelled: string[] = [];
  ports.paseo.cancelAgent = async (id) => void cancelled.push(id);
  return cancelled;
}

test("replay logs the cap first and puts spent/cap in each agent title", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row, control], { run: "run1", root, runDir });
  await tick();
  await tick();
  const first = readFileSync(join(runDir, "run.log"), "utf8").split("\n")[0];
  assert.equal(first, "cost cap $120.00 · 2 rounds × 3 arms (none, facts, facts+corrections) · reserve $1.20");
  assert.ok(calls.agents.length > 0 && calls.agents.every((a) => a.input.title.endsWith("$0.00/$120.00")));
  for (let guard = 0; replay.pendingAgents().length || calls.agents.length < 6; guard++) {
    for (const id of replay.pendingAgents()) await replay.onTurnEnded({ agentId: id });
    await tick();
    if (guard > 50) assert.fail("did not finish");
  }
  const result = await done;
  assert.equal(result.started, 6);
  assert.equal(rowsOf(runDir).length, 6);
  rmSync(root, { recursive: true, force: true });
});

test("a round that does not fit is not started", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  const replay = createMemoryReplay(ports);
  // 3 x 1.20 reserve = 3.60 > 3.00 cap.
  const result = await replay.replay([row], { run: "run1", root, runDir, costCap: 3 });
  assert.equal(calls.agents.length, 0);
  assert.equal(calls.workspaces.length, 0);
  assert.equal(result.stoppedByCap, true);
  assert.match(readFileSync(join(runDir, "run.log"), "utf8"), /^cost cap \$3\.00 · 1 rounds × 3 arms \(none, facts, facts\+corrections\) · reserve \$1\.20\n/);
  assert.match(readFileSync(join(runDir, "run.log"), "utf8"), /does not fit/);
  rmSync(root, { recursive: true, force: true });
});

test("reaching the cap cancels in-flight agents and writes stopped rows", async () => {
  const { root, runDir, calls, ports } = setup();
  const cancelled = withCaps(ports);
  const timers = fakeTimers();
  ports.timers = timers;
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir, costCap: 4, reserve: 1, pollMs: 10 });
  await tick();
  await tick();
  const ids = replay.pendingAgents();
  assert.equal(ids.length, 3);
  // Each agent has spent 0.5 (fake telemetry): 1.5 < 4, the poll leaves them running.
  timers.fire(10);
  await tick();
  assert.equal(replay.pendingAgents().length, 3);
  // Telemetry now reports 2 dollars per agent: 6 >= 4.
  ports.telemetry.lastTurn = async (agentId) => ({ at: "x", agentId, provider: "claude", step: null, used: 1, max: 2, event: "turn", costUsd: 2, explore: null }) as TelemetryRow;
  timers.fire(10);
  const result = await done;
  assert.equal(result.stoppedByCap, true);
  assert.deepEqual([...cancelled].sort(), [...ids].sort());
  const rows = rowsOf(runDir);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.stopped === "cap" && r.outcome === null));
  assert.equal(calls.archived.length, 3);
  assert.ok(calls.added.every((a) => !existsSync(a.dir)));
  rmSync(root, { recursive: true, force: true });
});

test("a finished agent's cost can reach the cap and stop its siblings", async () => {
  const { root, runDir, ports } = setup();
  const cancelled = withCaps(ports);
  ports.telemetry.lastTurn = async (agentId) => ({ at: "x", agentId, provider: "claude", step: null, used: 1, max: 2, event: "turn", costUsd: 2, explore: null }) as TelemetryRow;
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir, costCap: 4, reserve: 1 });
  await tick();
  await tick();
  const [first, ...rest] = replay.pendingAgents();
  await replay.onTurnEnded({ agentId: first });
  const result = await done;
  assert.equal(result.stoppedByCap, true);
  assert.deepEqual([...cancelled].sort(), [...rest].sort());
  const rows = rowsOf(runDir);
  assert.equal(rows.filter((r) => r.stopped === "cap").length, 2);
  assert.equal(rows.filter((r) => !r.stopped).length, 1);
  rmSync(root, { recursive: true, force: true });
});

test("a failed agent and a 45-minute timeout write error rows and clean up", async () => {
  const { root, runDir, calls, ports } = setup();
  const cancelled = withCaps(ports);
  const timers = fakeTimers();
  ports.timers = timers;
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir });
  await tick();
  await tick();
  const [a, b, c] = replay.pendingAgents();
  assert.ok(timers.scheduled.some((t) => t.ms === 45 * 60 * 1000));
  await replay.onAgentFailed({ agentId: a, error: "provider crashed" });
  writeFileSync(join(calls.workspaces[1].directory, ".harness", "state.md"), reviewState("- parse has no test"), "utf8");
  await replay.onTurnEnded({ agentId: b });
  timers.fire(45 * 60 * 1000);
  await done;
  const rows = rowsOf(runDir);
  assert.equal(rows.length, 3);
  assert.equal(rows.find((r) => r.error === "provider crashed")?.outcome, null);
  assert.ok(rows.some((r) => /timeout after 45 minutes/.test(r.error ?? "")));
  assert.equal(rows.filter((r) => !r.error).length, 1);
  assert.ok(cancelled.includes(a) && cancelled.includes(c) && !cancelled.includes(b));
  assert.equal(calls.archived.length, 3);
  assert.ok(calls.added.every((x) => !existsSync(x.dir)));
  rmSync(root, { recursive: true, force: true });
});

test("a rerun skips done rows, retries cap-stopped ones and removes orphan worktrees", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  const doneRow = (arm: string, extra: object = {}) => ({ run: "run1", initiative: row.initiative, story: "S7", round: 2, kind: "failed", arm, outcome: emptyOutcome, marker: "review-done", tokens: { used: 1, costUsd: 0.25 }, judgeCostUsd: 0, ...extra });
  writeFileSync(
    join(runDir, "results.jsonl"),
    `${[doneRow("none"), doneRow("facts"), doneRow("facts+corrections", { stopped: "cap" })].map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
  const orphan = join(runDir, "worktrees", "agent-memory-S7-r2-none");
  mkdirSync(orphan, { recursive: true });
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir });
  await tick();
  await tick();
  assert.ok(calls.removed.includes(orphan));
  assert.ok(calls.forgotten.includes(orphan));
  assert.equal(calls.agents.length, 1);
  assert.equal(calls.agents[0].input.labels["replay-arm"], "facts+corrections");
  // Earlier spend ($0.75) shows in the title.
  assert.ok(calls.agents[0].input.title.endsWith("$0.75/$120.00"));
  await replay.onTurnEnded({ agentId: replay.pendingAgents()[0] });
  await done;
  assert.equal(rowsOf(runDir).length, 4);
  rmSync(root, { recursive: true, force: true });
});

test("a bad cost cap is rejected before anything starts", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  await assert.rejects(createMemoryReplay(ports).replay([row], { run: "run1", root, runDir, costCap: 0 }), /bad cost cap/);
  assert.equal(calls.agents.length, 0);
});

// ---- Round 2 review fixes ----

test("a 'None' findings bullet is not a replay finding", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir });
  await tick();
  await tick();
  for (const id of replay.pendingAgents()) {
    const dir = calls.workspaces.find((w) => w.id === calls.agents[Number(id.slice(2)) - 1].workspace)!.directory;
    writeFileSync(join(dir, ".harness", "state.md"), reviewState("- None\n- No findings.\n- real problem"), "utf8");
    await replay.onTurnEnded({ agentId: id });
  }
  await done;
  assert.deepEqual(calls.judged[0].replay, ["real problem"]);
  rmSync(root, { recursive: true, force: true });
});

test("an unreadable judge reply is kept on the row", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  ports.judge = async () => ({ matches: null, costUsd: 0.003, reply: "I think replay 0 matches." });
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir });
  await tick();
  await tick();
  for (const id of replay.pendingAgents()) {
    const dir = calls.workspaces.find((w) => w.id === calls.agents[Number(id.slice(2)) - 1].workspace)!.directory;
    writeFileSync(join(dir, ".harness", "state.md"), reviewState("- parse has no test"), "utf8");
    await replay.onTurnEnded({ agentId: id });
  }
  await done;
  const first = rowsOf(runDir)[0];
  assert.equal(first.outcome, null);
  assert.equal(first.judgeCostUsd, 0.003);
  assert.equal(first.judgeReply, "I think replay 0 matches.");
  rmSync(root, { recursive: true, force: true });
});

test("a rerun retries error rows", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  const doneRow = (arm: string, extra: object = {}) => ({ run: "run1", initiative: row.initiative, story: "S7", round: 2, kind: "failed", arm, outcome: emptyOutcome, marker: "review-failed", tokens: { used: 1, costUsd: 0 }, judgeCostUsd: 0, ...extra });
  writeFileSync(
    join(runDir, "results.jsonl"),
    `${[doneRow("none"), doneRow("facts", { error: "git worktree add failed" }), doneRow("facts+corrections")].map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir });
  await tick();
  await tick();
  assert.deepEqual(calls.agents.map((a) => a.input.labels["replay-arm"]), ["facts"]);
  await replay.onTurnEnded({ agentId: replay.pendingAgents()[0] });
  await done;
  rmSync(root, { recursive: true, force: true });
});

test("classifier spend while building memory counts against the cap and is logged", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  ports.analyze = async (r, opts) => {
    calls.analyze.push({ root: r, opts: opts as Record<string, unknown> });
    return { spentUsd: 0.4 };
  };
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir, costCap: 50 });
  await tick();
  await tick();
  assert.equal(calls.analyze[0].opts.costCap, 50);
  assert.ok(calls.agents[0].input.title.endsWith("$0.40/$50.00"));
  assert.match(readFileSync(join(runDir, "run.log"), "utf8"), /classifier spent \$0\.40/);
  for (const id of replay.pendingAgents()) await replay.onTurnEnded({ agentId: id });
  await done;
  rmSync(root, { recursive: true, force: true });
});

test("a rerun archives replay agents and workspaces the dead plugin left in Paseo", async () => {
  const { root, runDir, calls, ports } = setup();
  const cancelled = withCaps(ports);
  ports.strays = async (run) => (run === "run1" ? [{ agentId: "old1", workspaceId: "wsOld" }, { agentId: "old2", workspaceId: null }] : []);
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir });
  await tick();
  await tick();
  assert.deepEqual(cancelled, ["old1", "old2"]);
  assert.ok(calls.archived.includes("wsOld"));
  for (const id of replay.pendingAgents()) await replay.onTurnEnded({ agentId: id });
  await done;
  rmSync(root, { recursive: true, force: true });
});

// ---- Rows a usage-limited session left behind ----

test("a Review still on starting with empty findings is an error row, not caught/missed, and a rerun retries it", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir, arms: [{ name: "facts", brief: "facts" }] });
  await tick();
  await tick();
  // The session died on the usage limit: its turn ended with the seeded state untouched.
  const dir = calls.workspaces[0].directory;
  writeFileSync(join(dir, ".harness", "state.md"), "## Status\nstarting\n\n## Plan\nx\n\n## Review findings\n\n## Preview\n", "utf8");
  await replay.onTurnEnded({ agentId: replay.pendingAgents()[0] });
  await done;
  const [first] = rowsOf(runDir);
  assert.equal(first.marker, "starting");
  assert.equal(first.outcome, null, "no caught/notCaught/new: the recorded findings are not counted as missed");
  assert.match(first.error, /review ended on marker starting/);
  assert.equal(calls.judged.length, 0);
  assert.equal(existsSync(join(runDir, "new-findings.md")), false);

  const again = createMemoryReplay(ports);
  const rerun = again.replay([row], { run: "run1", root, runDir, arms: [{ name: "facts", brief: "facts" }] });
  await tick();
  await tick();
  assert.equal(again.pendingAgents().length, 1, "the error row is picked up on the next run");
  await again.onTurnEnded({ agentId: again.pendingAgents()[0] });
  await rerun;
  rmSync(root, { recursive: true, force: true });
});

test("a rerun retries rows with no outcome or an unfinished marker, even without an error field", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  const old = (arm: string, extra: object) => ({ run: "run1", initiative: row.initiative, story: "S7", round: 2, kind: "failed", arm, tokens: { used: 1, costUsd: 0 }, judgeCostUsd: 0, ...extra });
  writeFileSync(
    join(runDir, "results.jsonl"),
    `${[
      old("none", { marker: "review-done", outcome: null }),
      old("facts", { marker: "starting", outcome: { caught: [], notCaught: row.findings, new: [] } }),
      old("facts+corrections", { marker: "review-done", outcome: emptyOutcome }),
    ].map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir });
  await tick();
  await tick();
  assert.deepEqual(calls.agents.map((a) => a.input.labels["replay-arm"]), ["none", "facts"]);
  for (const id of replay.pendingAgents()) await replay.onTurnEnded({ agentId: id });
  await done;
  rmSync(root, { recursive: true, force: true });
});

test("the arms option limits a run to those arms", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir, arms: [{ name: "none" }, { name: "facts", brief: "facts" }] });
  await tick();
  await tick();
  assert.deepEqual(calls.agents.map((a) => a.input.labels["replay-arm"]), ["none", "facts"]);
  assert.match(readFileSync(join(runDir, "run.log"), "utf8"), /1 rounds × 2 arms \(none, facts\)/);
  for (const id of replay.pendingAgents()) await replay.onTurnEnded({ agentId: id });
  await done;
  rmSync(root, { recursive: true, force: true });
});

// ---- A second ## Status section, and re-judging without a rerun ----

test("a Review that wrote a second ## Status below the seeded one records its own marker", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir, arms: [{ name: "facts", brief: "facts" }] });
  await tick();
  await tick();
  const dir = calls.workspaces[0].directory;
  const state = "## Status\nstarting\n\n## Plan\nx\n\n## Evidence\n\n## Status\nreview-done\nFix the thing\n\n## Review findings\n- parse has no test\n";
  writeFileSync(join(dir, ".harness", "state.md"), state, "utf8");
  await replay.onTurnEnded({ agentId: replay.pendingAgents()[0] });
  await done;
  const [first] = rowsOf(runDir);
  assert.equal(first.marker, "review-done");
  assert.equal(first.error, undefined);
  assert.ok(first.outcome);
  rmSync(root, { recursive: true, force: true });
});

test("a judge failure row carries the replay's findings", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  ports.judge = async () => ({ matches: null, costUsd: 0.003 });
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir, arms: [{ name: "facts", brief: "facts" }] });
  await tick();
  await tick();
  writeFileSync(join(calls.workspaces[0].directory, ".harness", "state.md"), reviewState("- parse has no test"), "utf8");
  await replay.onTurnEnded({ agentId: replay.pendingAgents()[0] });
  await done;
  const [first] = rowsOf(runDir);
  assert.equal(first.error, "judge gave no verdict");
  assert.deepEqual(first.replayFindings, ["parse has no test"]);
  rmSync(root, { recursive: true, force: true });
});

const judgeFailed = (arm: string, extra: object = {}) => ({
  run: "run1",
  initiative: row.initiative,
  story: "S7",
  round: 2,
  kind: "failed",
  arm,
  outcome: null,
  explore: { reads: 1, searches: 0, files: 1, chars: 10, edited: false },
  tokens: { used: 1, costUsd: 0.9 },
  judgeCostUsd: 0.003,
  marker: "review-done",
  error: "judge gave no verdict",
  ...extra,
});

test("a rerun re-judges a judge failure row instead of rerunning its review", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  writeFileSync(join(runDir, "results.jsonl"), `${JSON.stringify(judgeFailed("facts", { replayFindings: ["parse has no test"] }))}\n`, "utf8");
  const replay = createMemoryReplay(ports);
  const result = await replay.replay([row], { run: "run1", root, runDir, arms: [{ name: "facts", brief: "facts" }] });
  assert.equal(calls.agents.length, 0);
  assert.equal(result.started, 0);
  assert.deepEqual(calls.judged, [{ recorded: row.findings, replay: ["parse has no test"] }]);
  const rows = rowsOf(runDir);
  assert.equal(rows.length, 2);
  const last = rows[1];
  assert.equal(last.error, undefined);
  assert.equal(last.marker, "review-done");
  assert.deepEqual(last.outcome, { caught: ["missing test for parse"], notCaught: ["uses any in the loader"], new: [] });
  assert.deepEqual(last.tokens, { used: null, costUsd: null });
  assert.equal(last.judgeCostUsd, 0.002);
  assert.deepEqual(last.explore, judgeFailed("facts").explore);
  assert.deepEqual(last.replayFindings, ["parse has no test"]);
  assert.match(readFileSync(join(runDir, "run.log"), "utf8"), /re-judged agent-memory\/S7 r2 facts/);
  rmSync(root, { recursive: true, force: true });
});

test("a re-judge that fails again writes another judge failure row for the next run", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  ports.judge = async () => ({ matches: null, costUsd: 0.004 });
  writeFileSync(join(runDir, "results.jsonl"), `${JSON.stringify(judgeFailed("facts", { replayFindings: ["parse has no test"] }))}\n`, "utf8");
  await createMemoryReplay(ports).replay([row], { run: "run1", root, runDir, arms: [{ name: "facts", brief: "facts" }] });
  assert.equal(calls.agents.length, 0);
  const last = rowsOf(runDir)[1];
  assert.equal(last.error, "judge gave no verdict");
  assert.deepEqual(last.replayFindings, ["parse has no test"]);
  assert.deepEqual(last.tokens, { used: null, costUsd: null });
  assert.equal(last.judgeCostUsd, 0.004);
  rmSync(root, { recursive: true, force: true });
});

test("a judge failure row without replay findings is rerun as a full review", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  writeFileSync(join(runDir, "results.jsonl"), `${JSON.stringify(judgeFailed("facts"))}\n`, "utf8");
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir, arms: [{ name: "facts", brief: "facts" }] });
  await tick();
  await tick();
  assert.equal(calls.agents.length, 1);
  assert.equal(calls.judged.length, 0);
  await replay.onTurnEnded({ agentId: replay.pendingAgents()[0] });
  await done;
  rmSync(root, { recursive: true, force: true });
});

// ---- Lost-rounds mode: rerun only the rounds the usage limit killed ----
const LIMIT_NOTICE = "You've hit your 5-hour limit · resets 1:30pm (America/Chicago)";
const seededRow = (round: number, extra: object = {}) => ({
  run: "run1",
  initiative: row.initiative,
  story: "S7",
  round,
  kind: "failed",
  arm: "facts",
  outcome: null,
  marker: null,
  tokens: { used: 1, costUsd: 0.25 },
  judgeCostUsd: 0,
  ...extra,
});
const lostCorpus = [1, 2, 3, 4, 5].map((round) => ({ ...row, round }));
const seed = (runDir: string, rows: object[]) =>
  writeFileSync(join(runDir, "results.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

test("lost-rounds mode reruns only the pair whose latest row is a usage-limit error", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  seed(runDir, [
    seededRow(1, { outcome: emptyOutcome, marker: "review-done" }),
    seededRow(2, { error: LIMIT_NOTICE }),
    seededRow(3, { error: "timeout after 45 minutes" }),
    // round 4 was never run
    judgeFailed("facts", { round: 5, replayFindings: ["parse has no test"] }),
  ]);
  const replay = createMemoryReplay(ports);
  const done = replay.replay(lostCorpus, { run: "run1", root, runDir, arms: [{ name: "facts", brief: "facts" }], lostRounds: true });
  await tick();
  await tick();
  // Only round 2 launched; the judge-failure row of round 5 was not judged again.
  assert.deepEqual(calls.agents.map((a) => a.input.labels["replay-round"]), ["2"]);
  await replay.onTurnEnded({ agentId: replay.pendingAgents()[0] });
  const result = await done;
  assert.equal(result.rounds, 1);
  assert.equal(rowsOf(runDir).length, 5);
  assert.equal(calls.judged.length, 0);
  rmSync(root, { recursive: true, force: true });
});

test("lost-rounds mode counts only its own spend against the cap and logs the cap", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  // Earlier rows already cost $48 of a $50 cap.
  seed(runDir, [seededRow(2, { error: LIMIT_NOTICE, tokens: { used: 1, costUsd: 48 } })]);
  const replay = createMemoryReplay(ports);
  const done = replay.replay(lostCorpus, { run: "run1", root, runDir, arms: [{ name: "facts", brief: "facts" }], lostRounds: true, costCap: 50 });
  await tick();
  await tick();
  assert.equal(calls.agents.length, 1);
  assert.ok(calls.agents[0].input.title.endsWith("$0.00/$50.00"));
  await replay.onTurnEnded({ agentId: replay.pendingAgents()[0] });
  const result = await done;
  assert.equal(result.stoppedByCap, false);
  assert.match(readFileSync(join(runDir, "run.log"), "utf8"), /cost cap \$50\.00 · 1 rounds/);
  rmSync(root, { recursive: true, force: true });
});

test("lost-rounds mode stops at the next round when a round hits the usage limit again", async () => {
  const { root, runDir, calls, ports } = setup();
  withCaps(ports);
  seed(runDir, [seededRow(1, { error: LIMIT_NOTICE }), seededRow(2, { error: LIMIT_NOTICE })]);
  const replay = createMemoryReplay(ports);
  const done = replay.replay(lostCorpus, { run: "run1", root, runDir, arms: [{ name: "facts", brief: "facts" }], lostRounds: true });
  await tick();
  await tick();
  await replay.onAgentFailed({ agentId: replay.pendingAgents()[0], error: LIMIT_NOTICE });
  const result = await done;
  // Round 2 was never launched; the run says why.
  assert.deepEqual(calls.agents.map((a) => a.input.labels["replay-round"]), ["1"]);
  assert.equal(result.stoppedByLimit, true);
  assert.match(readFileSync(join(runDir, "run.log"), "utf8"), /S7 r1 hit the usage limit again/);
  rmSync(root, { recursive: true, force: true });
});

// ---- Cycle 5: the runner runs arm specs ----

const experimentArms: ArmSpec[] = [
  { name: "A" },
  { name: "B", prompt: "Check every new function has a test.", skill: "experiment", model: "opus", config: { thinkingOptionId: "high" } },
];

test("a two-arm spec corpus gives B its prompt text, skill line and config, and A today's prompt and config", async () => {
  const { root, runDir, calls, ports } = setup();
  const installed: { dir: string; skill: string }[] = [];
  ports.installSkill = async (dir, skill) => {
    installed.push({ dir, skill });
    return { name: skill, path: `.skills/${skill}` };
  };
  const replay = createMemoryReplay(ports);
  const ids = await replay.runRound({ run: "run1", root, runDir }, row, experimentArms);

  // Assert: no arm has a brief, so no memory is built.
  assert.equal(ids.length, 2);
  assert.equal(calls.analyze.length, 0);
  const agentOf = (arm: string) => must(calls.agents.find((a) => a.input.labels["replay-arm"] === arm), arm);
  const a = agentOf("A");
  const b = agentOf("B");

  // A matches today's bare prompt and config.
  const story = { id: "S7", title: row.title, body: row.body, ticketKey: null, ticketUrl: null, storyFile: null, storiesDir: null, phaseLabel: null, phaseTitle: null, architectureFile: null, initiativeTitle: null, initiativeFile: null, branch: "", base: "base000" };
  const extra = { round: 2, plan: row.plan, findingsOnly: true };
  assert.equal(a.input.prompt, stepPrompt("review", story, extra));
  assert.equal(a.input.config, config);

  // B gets the skill line from the installed skill, then its prompt text; config is the base merged with spec.config and spec.model.
  assert.equal(b.input.prompt.startsWith(stepPrompt("review", story, { ...extra, skills: [{ name: "experiment", path: ".skills/experiment" }] })), true);
  assert.ok(b.input.prompt.includes("Also use these skills: experiment (.skills/experiment)."));
  assert.ok(b.input.prompt.includes("Check every new function has a test."));
  assert.deepEqual(b.input.config, { ...config, provider: "claude/opus", thinkingOptionId: "high" });
  assert.equal(installed.length, 1);
  assert.equal(installed[0].skill, "experiment");
  assert.ok(installed[0].dir.endsWith("-B"));
  for (const id of ids) await replay.onAgentFailed({ agentId: id }); // clears the agents' timeout timers
  rmSync(root, { recursive: true, force: true });
});

test("a skill arm without an installSkill port gets an error row and does not run without its skill", async () => {
  const { root, runDir, calls, ports } = setup();
  const replay = createMemoryReplay(ports);
  await assert.rejects(replay.runRound({ run: "run1", root, runDir }, row, experimentArms), /installSkill/);

  // A still runs; B has an error row and its worktree is cleaned up.
  assert.deepEqual(calls.agents.map((x) => x.input.labels["replay-arm"]), ["A"]);
  const rows = rowsOf(runDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].arm, "B");
  assert.match(rows[0].error, /installSkill/);
  assert.equal(calls.removed.length, 1);
  for (const id of replay.pendingAgents()) await replay.onAgentFailed({ agentId: id });
  rmSync(root, { recursive: true, force: true });
});

test("memory is still built when one arm has a brief", async () => {
  const { root, runDir, calls, ports } = setup();
  const replay = createMemoryReplay(ports);
  const ids = await replay.runRound({ run: "run1", root, runDir }, row, [{ name: "A" }, { name: "B", brief: "facts" }]);
  assert.equal(calls.analyze.length, 1);
  const b = must(calls.agents.find((x) => x.input.labels["replay-arm"] === "B"), "B");
  assert.ok(b.input.prompt.includes("- brief for B"));
  for (const id of ids) await replay.onAgentFailed({ agentId: id });
  rmSync(root, { recursive: true, force: true });
});

test("replay with an experiment copies experiment.json into the run folder before the first agent starts and logs finished at the end", async () => {
  const { root, runDir, calls, ports } = setup();
  const experiment: Experiment = { name: "run1", hypothesis: "B is better", passBar: { metric: "caught", better: "higher", minDelta: 1 }, arms: [{ name: "A" }, { name: "B", model: "opus" }] };
  const copied: boolean[] = [];
  const createAgent = ports.paseo.createAgent;
  ports.paseo.createAgent = async (workspace, input) => {
    copied.push(existsSync(join(runDir, "experiment.json")));
    return createAgent(workspace, input);
  };
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir, arms: experiment.arms, experiment, pollMs: 1_000_000 });
  while (replay.pendingAgents().length < 2) await tick();
  for (const id of replay.pendingAgents()) await replay.onAgentFailed({ agentId: id });
  await done;

  // The copy is there when the first agent starts, and the log ends with finished.
  assert.deepEqual(copied, [true, true]);
  assert.deepEqual(JSON.parse(readFileSync(join(runDir, "experiment.json"), "utf8")), experiment);
  const lines = readFileSync(join(runDir, "run.log"), "utf8").trim().split("\n");
  assert.match(lines[lines.length - 1], /finished/);
  assert.equal(calls.agents.length, 2);
  rmSync(root, { recursive: true, force: true });
});

test("replay without an experiment writes no experiment.json", async () => {
  const { root, runDir, ports } = setup();
  const replay = createMemoryReplay(ports);
  await replay.replay([], { run: "run1", root, runDir });
  assert.equal(existsSync(join(runDir, "experiment.json")), false);
  rmSync(root, { recursive: true, force: true });
});

test("a qualified model replaces the provider whole", async () => {
  const { root, runDir, calls, ports } = setup();
  const replay = createMemoryReplay(ports);
  const ids = await replay.runRound({ run: "run1", root, runDir }, row, [{ name: "A" }, { name: "B", model: "cursor/grok-4.7" }]);
  const b = must(calls.agents.find((x) => x.input.labels["replay-arm"] === "B"), "B");
  assert.equal((b.input.config as AgentCreateConfig).provider, "cursor/grok-4.7");
  for (const id of ids) await replay.onAgentFailed({ agentId: id });
  rmSync(root, { recursive: true, force: true });
});

test("a resume with a changed pass bar is refused and leaves the frozen experiment.json alone", async () => {
  const { root, runDir, calls, ports } = setup();
  const experiment: Experiment = { name: "run1", hypothesis: "B is better", passBar: { metric: "caught", better: "higher", minDelta: 1 }, arms: [{ name: "A" }, { name: "B", model: "opus" }] };
  const frozen = `${JSON.stringify(experiment, null, 2)}\n`;
  writeFileSync(join(runDir, "experiment.json"), frozen);
  const edited = { ...experiment, passBar: { ...experiment.passBar, minDelta: 0 } };
  const replay = createMemoryReplay(ports);
  await assert.rejects(replay.replay([row], { run: "run1", root, runDir, arms: edited.arms, experiment: edited }), /new experiment/);
  assert.equal(readFileSync(join(runDir, "experiment.json"), "utf8"), frozen);
  assert.equal(calls.agents.length, 0);
  rmSync(root, { recursive: true, force: true });
});

test("the cost cap stops both arms of an experiment", async () => {
  const { root, runDir, calls, ports } = setup();
  const cancelled = withCaps(ports);
  const timers = fakeTimers();
  ports.timers = timers;
  ports.installSkill = async (_dir, skill) => ({ name: skill, path: `.skills/${skill}` });
  const replay = createMemoryReplay(ports);
  const done = replay.replay([row], { run: "run1", root, runDir, costCap: 2, reserve: 1, pollMs: 10, arms: experimentArms });
  await tick();
  await tick();
  const ids = replay.pendingAgents();
  assert.equal(ids.length, 2);
  ports.telemetry.lastTurn = async (agentId) => ({ at: "x", agentId, provider: "claude", step: null, used: 1, max: 2, event: "turn", costUsd: 2, explore: null }) as TelemetryRow;
  timers.fire(10);
  const result = await done;
  assert.equal(result.stoppedByCap, true);
  assert.deepEqual([...cancelled].sort(), [...ids].sort());
  const rows = rowsOf(runDir);
  assert.deepEqual(rows.map((r) => r.arm).sort(), ["A", "B"]);
  assert.ok(rows.every((r) => r.stopped === "cap"));
  assert.equal(calls.archived.length, 2);
  rmSync(root, { recursive: true, force: true });
});
