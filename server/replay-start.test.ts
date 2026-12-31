import { test } from "node:test";
import assert from "node:assert/strict";
import type { TelemetryRow } from "./context-telemetry";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastTurn, readArms, readExperiment, readRunName, replayAgentConfig } from "./replay-start";

const row = (agentId: string, event: TelemetryRow["event"], costUsd: number): TelemetryRow => ({
  at: "2026-10-10T00:00:00.000Z",
  agentId,
  provider: "claude",
  step: "review",
  used: 1_000,
  max: 200_000,
  event,
  costUsd,
});

test("lastTurn: the agent's last turn or turn.stopped row, skipping other events and agents", async () => {
  const rows = [row("a1", "turn", 1), row("a1", "turn.stopped", 2), row("a1", "warning", 3), row("b1", "turn", 4)];
  assert.equal((await lastTurn("a1", async () => rows))?.costUsd, 2);
  assert.equal(await lastTurn("c1", async () => rows), null);
});

test("readArms: the arms file in ARMS order, undefined when absent or empty, and an unknown arm throws", () => {
  const root = mkdtempSync(join(tmpdir(), "replay-arms-"));
  mkdirSync(join(root, ".harness", "replay"), { recursive: true });
  const file = join(root, ".harness", "replay", "arms");
  assert.equal(readArms(root), undefined);
  writeFileSync(file, "facts\nnone\n");
  assert.deepEqual(readArms(root), ["none", "facts"]);
  writeFileSync(file, "  \n");
  assert.equal(readArms(root), undefined);
  writeFileSync(file, "facts fact+corrections");
  assert.throws(() => readArms(root), /unknown arm fact\+corrections/);
  rmSync(root, { recursive: true, force: true });
});

test("readRunName: the run-name file's name, \"run\" when absent or empty, and a name that is not one plain path segment throws", () => {
  const root = mkdtempSync(join(tmpdir(), "replay-run-name-"));
  mkdirSync(join(root, ".harness", "replay"), { recursive: true });
  const file = join(root, ".harness", "replay", "run-name");
  assert.equal(readRunName(root), "run");
  writeFileSync(file, "findings-only\n");
  assert.equal(readRunName(root), "findings-only");
  writeFileSync(file, "  \n");
  assert.equal(readRunName(root), "run");
  for (const bad of ["../escape", "a/b", ".hidden", "two words"]) {
    writeFileSync(file, bad);
    assert.throws(() => readRunName(root), /run-name/);
  }
  rmSync(root, { recursive: true, force: true });
});

test("replayAgentConfig: Claude's Review model when agent-memory sets models: claude, else the fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "replay-models-"));
  try {
    const fallback = async () => ({ provider: "cursor/claude-opus-5-5" });
    assert.equal((await replayAgentConfig(root, fallback)).provider, "cursor/claude-opus-5-5");
    assert.equal((await replayAgentConfig(null, fallback)).provider, "cursor/claude-opus-5-5");
    const dir = join(root, ".harness", "initiatives", "agent-memory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "initiative.md"), "---\nloop: on\nmodels: claude\n---\n# Agent Memory\n");
    assert.equal((await replayAgentConfig(root, fallback)).provider, "claude/claude-opus-5-5");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const passBar = { metric: "caught", better: "higher", minDelta: 1 };
const goodExperiment = {
  name: "skill-vs-none",
  hypothesis: "The experiment skill catches more.",
  passBar,
  arms: [{ name: "A" }, { name: "B", skill: "experiment", model: "opus" }],
};

function withExperiment(body: unknown, check: (root: string, file: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "replay-experiment-"));
  mkdirSync(join(root, ".harness", "replay"), { recursive: true });
  const file = join(root, ".harness", "replay", "experiment.json");
  if (body !== undefined) writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  try {
    check(root, file);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("readExperiment: a valid file gives its name, hypothesis, pass bar and arm specs, and a missing file gives undefined", () => {
  withExperiment(goodExperiment, (root) => assert.deepEqual(readExperiment(root), goodExperiment));
  withExperiment(undefined, (root) => assert.equal(readExperiment(root), undefined));
});

test("readExperiment: a missing hypothesis or pass bar, not exactly two arms, or a duplicate or bad arm name throws", () => {
  const { hypothesis: _h, ...noHypothesis } = goodExperiment;
  const { passBar: _p, ...noPassBar } = goodExperiment;
  const cases: [string, unknown, RegExp][] = [
    ["no hypothesis", noHypothesis, /hypothesis/],
    ["no pass bar", noPassBar, /passBar/],
    ["one arm", { ...goodExperiment, arms: [{ name: "A" }] }, /two arms/],
    ["three arms", { ...goodExperiment, arms: [{ name: "A" }, { name: "B" }, { name: "C" }] }, /two arms/],
    ["duplicate arm", { ...goodExperiment, arms: [{ name: "A" }, { name: "A" }] }, /duplicate/],
    ["space in name", { ...goodExperiment, arms: [{ name: "A" }, { name: "B b" }] }, /arm name/],
    ["pipe in name", { ...goodExperiment, arms: [{ name: "A" }, { name: "B|b" }] }, /arm name/],
    ["colon in name", { ...goodExperiment, arms: [{ name: "A" }, { name: "B:b" }] }, /arm name/],
    ["not json", "{nope", /experiment\.json/],
    ["metric typo", { ...goodExperiment, passBar: { ...passBar, metric: "caugth" } }, /passBar\.metric/],
    ["bad direction", { ...goodExperiment, passBar: { ...passBar, better: "up" } }, /passBar\.better/],
    ["non-numeric minDelta", { ...goodExperiment, passBar: { ...passBar, minDelta: "1" } }, /minDelta/],
    ["zero minRounds", { ...goodExperiment, passBar: { ...passBar, minRounds: 0 } }, /minRounds/],
    ["unknown brief", { ...goodExperiment, arms: [{ name: "A" }, { name: "B", brief: "fact" }] }, /brief/],
  ];
  for (const [label, body, message] of cases) {
    withExperiment(body, (root) => assert.throws(() => readExperiment(root), message, label));
  }
});
