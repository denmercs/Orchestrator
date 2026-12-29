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
    "realCaptureCorrections",
    "realDistillMemory",
    "realRefreshMemory",
    "realSeedMemory",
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
    "recheckSecondReview",
    "releasePhase",
    "rememberHost",
    "reopen",
    "rerunVerify",
    "resumeManagerPause",
    "resumePrompt",
    "resumeStuck",
    "retryStep",
    "reviewConfig",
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
  // One LoopContext owns the loop's state; a module-level let, var, Map, Set, array or object would be a second owner.
  for (const name of concernFiles()) {
    const topLevel = readFileSync(join(folder, name), "utf8")
      .split(/\r?\n/)
      .filter((line) => /^\S/.test(line));
    for (const line of topLevel) {
      assert.ok(!/^(export\s+)?(let|var)\s/.test(line), `${name} has top-level let/var: ${line}`);
      // Only a top-level variable counts: a default parameter (`owned = new Set()`) is fresh per call.
      if (!/^(export\s+)?const\s/.test(line)) continue;
      // A constant lookup table filled from a literal list (`new Set(["a", "b"])`) is not state; an empty one is.
      const constantTable = /new (Map|Set)(<[^>(]*>)?\(\[\s*["'\w]/.test(line);
      assert.ok(constantTable || !/new (Map|Set)\b/.test(line), `${name} has top-level new Map/Set: ${line}`);
      assert.ok(!/=\s*(\[\]|\{\})\s*(as\b.*)?;?\s*$/.test(line), `${name} has a top-level empty array/object: ${line}`);
    }
  }
});

test("each module in the folder stays under 700 lines", () => {
  for (const name of concernFiles()) {
    const lines = countLines(readFileSync(join(folder, name), "utf8"));
    assert.ok(lines < MAX_LINES, `${name} is ${lines} lines`);
  }
});

test("the entry is under 400 lines", () => {
  const lines = countLines(readFileSync(join(folder, "..", "initiative-loop.ts"), "utf8"));
  assert.ok(lines < 400, `server/initiative-loop.ts is ${lines} lines`);
});

test("Resume on a manager pause is callable without the loop as its receiver, with the same signature as before the split", async () => {
  const loop = entry.createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
  );
  // A `this` parameter would change the declared signature (`resumeManagerPause(input: StoryRef)`); this fails to compile if one comes back.
  const noReceiver: unknown extends ThisParameterType<typeof loop.resumeManagerPause> ? true : never = true;
  assert.equal(noReceiver, true);
  // Detached from the loop it still answers: a story that isn't on any board is refused, not a crash.
  const { resumeManagerPause } = loop;
  const result = await resumeManagerPause({ repo: join(folder, "no-such-repo"), initiative: "demo", storyId: "S1" });
  assert.equal(result.status, null);
  assert.match(result.error ?? "", /isn't on that board/);
});
