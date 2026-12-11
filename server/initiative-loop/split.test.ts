import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_LOOP_CONFIG } from "../../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../../shared/agent-runner";
import { DEFAULT_PHASES } from "../../shared/pipeline";
import { countLines } from "../../test-support/size-guard";
import * as entry from "../initiative-loop";

const folder = dirname(fileURLToPath(import.meta.url));
const MAX_LINES = 700;

// The folder may not exist yet while the split is in progress: no files, nothing to guard.
const concernFiles = (): string[] =>
  existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).sort() : [];

test("the entry module still exports the same runtime names", () => {
  // Callers import these from "./initiative-loop"; moving code must not drop or add one.
  assert.deepEqual(Object.keys(entry).sort(), [
    "LEGACY_HOLD",
    "RESTART_LINE",
    "RESUME_LINE",
    "activePhase",
    "createInitiativeLoop",
    "initiativeAt",
    "initiativeLoopsFile",
    "phaseHeld",
    "readRegistry",
    "readyStories",
    "storyCap",
  ]);
});

test("createInitiativeLoop still returns the same methods", () => {
  const loop = entry.createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
  );
  assert.deepEqual(Object.keys(loop).sort(), [
    "adopted",
    "capInfo",
    "clearPause",
    "closedPr",
    "fill",
    "fixConflicts",
    "gateStory",
    "grantRound",
    "handOver",
    "holdPhase",
    "holdStory",
    "leaveStopped",
    "markDiscovered",
    "mergeInfo",
    "mergeStory",
    "onPermissionRequested",
    "onPermissionResolved",
    "onTurnEnded",
    "pauseStory",
    "raiseCap",
    "raiseCapTo",
    "releasePhase",
    "rememberHost",
    "reopen",
    "resumeManagerPause",
    "resumePrompt",
    "resumeStuck",
    "retryStep",
    "roundInfo",
    "setPauseAfterStep",
    "start",
    "stepActive",
    "stepRunning",
    "stop",
    "tick",
    "wouldStart",
    "wouldStartAll",
  ]);
});

test("the shared context lives in server/initiative-loop/context.ts", () => {
  // Every concern module takes this one context, so it has to exist before anything moves.
  assert.ok(existsSync(join(folder, "context.ts")), "server/initiative-loop/context.ts is missing");
});

test("no module in the folder names the Paseo host", () => {
  // Only the entry file is read by the host-seam contract test, so the folder needs its own check.
  for (const name of concernFiles()) {
    const text = readFileSync(join(folder, name), "utf8");
    assert.ok(!text.includes("@getpaseo"), `${name} names @getpaseo`);
    assert.ok(!text.includes("loop-host-paseo"), `${name} names loop-host-paseo`);
  }
});

test("no module in the folder declares top-level mutable state", () => {
  // One LoopContext owns the loop's state; a module-level let, Map or Set would be a second owner.
  for (const name of concernFiles()) {
    const topLevel = readFileSync(join(folder, name), "utf8")
      .split(/\r?\n/)
      .filter((line) => /^\S/.test(line));
    for (const line of topLevel) {
      assert.ok(!/^(export\s+)?let\s/.test(line), `${name} has top-level let: ${line}`);
      // A constant lookup table filled from a literal list (`new Set(["a", "b"])`) is not state; an empty one is.
      const constantTable = /new (Map|Set)(<[^>(]*>)?\(\[\s*["'\w]/.test(line);
      // Only a top-level variable counts: a default parameter (`owned = new Set()`) is fresh per call.
      const declaresVariable = /^(export\s+)?(const|let|var)\s/.test(line);
      assert.ok(constantTable || !declaresVariable || !/new (Map|Set)\b/.test(line), `${name} has top-level new Map/Set: ${line}`);
    }
  }
});

test("each module in the folder stays under 700 lines", () => {
  for (const name of concernFiles()) {
    const lines = countLines(readFileSync(join(folder, name), "utf8"));
    assert.ok(lines < MAX_LINES, `${name} is ${lines} lines`);
  }
});

// Whether a source file declares `name` (a function, const, let, var or type), as opposed to importing or re-exporting it.
const defines = (source: string, name: string): boolean =>
  new RegExp("^[ ]*(export )?(async )?(function|const|let|var|type) " + name + "(?![A-Za-z0-9_$])", "m").test(source);

test("the registry and common helpers no longer live in the entry", () => {
  const source = readFileSync(join(folder, "..", "initiative-loop.ts"), "utf8");
  for (const name of ["readyStories", "initiativeAt", "block"]) {
    assert.ok(!defines(source, name), `server/initiative-loop.ts still defines ${name}`);
  }
  assert.ok(defines(readFileSync(join(folder, "registry.ts"), "utf8"), "readyStories"), "registry.ts doesn't define readyStories");
  assert.ok(defines(readFileSync(join(folder, "registry.ts"), "utf8"), "initiativeAt"), "registry.ts doesn't define initiativeAt");
  assert.ok(defines(readFileSync(join(folder, "common.ts"), "utf8"), "block"), "common.ts doesn't define block");
});

test("the step starting code no longer lives in the entry", () => {
  const source = readFileSync(join(folder, "..", "initiative-loop.ts"), "utf8");
  const steps = existsSync(join(folder, "steps.ts")) ? readFileSync(join(folder, "steps.ts"), "utf8") : "";
  for (const name of ["startStep", "startStory", "advance"]) {
    assert.ok(!defines(source, name), `server/initiative-loop.ts still defines ${name}`);
    assert.ok(defines(steps, name), `steps.ts doesn't define ${name}`);
  }
});

test("the PR code no longer lives in the entry", () => {
  const source = readFileSync(join(folder, "..", "initiative-loop.ts"), "utf8");
  const pr = existsSync(join(folder, "pr.ts")) ? readFileSync(join(folder, "pr.ts"), "utf8") : "";
  for (const name of ["openPr", "finishFix", "recordMerged", "watchPr", "recheckPrBlock"]) {
    assert.ok(!defines(source, name), `server/initiative-loop.ts still defines ${name}`);
    assert.ok(defines(pr, name), `pr.ts doesn't define ${name}`);
  }
  // The public PR methods move too: the entry no longer spells them out, it spreads them from pr.ts.
  for (const name of ["closedPr", "mergeInfo", "mergeStory", "fixConflicts"]) {
    assert.ok(!new RegExp("^[ ]*(async )?" + name + "[(]", "m").test(source), `server/initiative-loop.ts still defines the method ${name}`);
    assert.ok(new RegExp("^[ ]*(async )?" + name + "[(]", "m").test(pr), `pr.ts doesn't define the method ${name}`);
  }
});

test("the turn-end code no longer lives in the entry", () => {
  const source = readFileSync(join(folder, "..", "initiative-loop.ts"), "utf8");
  const turnEnd = existsSync(join(folder, "turn-end.ts")) ? readFileSync(join(folder, "turn-end.ts"), "utf8") : "";
  for (const name of ["roundNudge", "reconcile", "resumeLateAnswer"]) {
    assert.ok(!defines(source, name), `server/initiative-loop.ts still defines ${name}`);
    assert.ok(defines(turnEnd, name), `turn-end.ts doesn't define ${name}`);
  }
  // The turn-end methods move too: the entry spreads them from turn-end.ts.
  for (const name of ["resumePrompt", "handOver", "stepActive", "onTurnEnded", "onPermissionRequested", "onPermissionResolved"]) {
    assert.ok(!new RegExp("^[ ]*(async )?" + name + "[(]", "m").test(source), `server/initiative-loop.ts still defines the method ${name}`);
    assert.ok(new RegExp("^[ ]*(async )?" + name + "[(]", "m").test(turnEnd), `turn-end.ts doesn't define the method ${name}`);
  }
});

test("the supervision code no longer lives in the entry", () => {
  const source = readFileSync(join(folder, "..", "initiative-loop.ts"), "utf8");
  const supervision = existsSync(join(folder, "supervision.ts")) ? readFileSync(join(folder, "supervision.ts"), "utf8") : "";
  for (const name of ["supervise", "sweep"]) {
    assert.ok(!defines(source, name), `server/initiative-loop.ts still defines ${name}`);
    assert.ok(defines(supervision, name), `supervision.ts doesn't define ${name}`);
  }
  // The tick moves too: the entry spreads it from supervision.ts.
  assert.ok(!new RegExp("^[ ]*(async )?tick[(]", "m").test(source), "server/initiative-loop.ts still defines the method tick");
  assert.ok(new RegExp("^[ ]*(async )?tick[(]", "m").test(supervision), "supervision.ts doesn't define the method tick");
});

test("the Control Room code no longer lives in the entry", () => {
  const source = readFileSync(join(folder, "..", "initiative-loop.ts"), "utf8");
  const controls = existsSync(join(folder, "controls.ts")) ? readFileSync(join(folder, "controls.ts"), "utf8") : "";
  for (const name of ["holdPhase", "grantRound", "retryStep"]) {
    assert.ok(!new RegExp("^[ ]*(async )?" + name + "[(]", "m").test(source), `server/initiative-loop.ts still defines the method ${name}`);
    assert.ok(new RegExp("^[ ]*(async )?" + name + "[(]", "m").test(controls), `controls.ts doesn't define the method ${name}`);
  }
});

test("the entry is under 400 lines", () => {
  const lines = countLines(readFileSync(join(folder, "..", "initiative-loop.ts"), "utf8"));
  assert.ok(lines < 400, `server/initiative-loop.ts is ${lines} lines`);
});
