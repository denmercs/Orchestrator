import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentCreateConfig } from "../shared/agent-runner";
import { sliceDir } from "./factory/layout";
import { wiscodesQuickpressStepConfig } from "./factory/manager";
import { missionHooks, QUICKPRESS_REA_MISSION, WISCODES_QUICKPRESS_MISSION } from "./mission-hooks";
import { missionModelsApply } from "./mission-models";
import { quickpressSeatLines } from "./quickpress-rea-factory";
import { DEFAULT_REA_EVIDENCE_REL } from "./quickpress-rea-pack-check";
import type { FactorySlice } from "../shared/factory";

const sliceOf = (mission: string): FactorySlice =>
  ({ id: "s-1", mission, spec: "", state: { kind: "slice", phase: "build", worktree: "", run: true } }) as unknown as FactorySlice;

const REGISTERED = [QUICKPRESS_REA_MISSION, WISCODES_QUICKPRESS_MISSION];

test("missionHooks: both registered missions take their models from pipeline.json; others have no hooks", () => {
  for (const mission of REGISTERED) assert.equal(missionHooks(mission)?.modelsFromPipeline, true);
  for (const mission of ["other", "toString", "", null, undefined]) assert.equal(missionHooks(mission), null);
});

test("missionHooks: both registered missions carry the pack evidence folder, pinned to the mission module's default", () => {
  for (const mission of REGISTERED) assert.equal(missionHooks(mission)?.packEvidenceRel, DEFAULT_REA_EVIDENCE_REL);
});

test("missionModelsApply: true for registered missions, false for others", () => {
  for (const mission of REGISTERED) assert.equal(missionModelsApply(mission), true);
  for (const mission of ["other", null, undefined]) assert.equal(missionModelsApply(mission), false);
});

test("wiscodesQuickpressStepConfig: a registered mission with no pipeline.json takes the hook's step model, others fall back", async () => {
  const profiles = { config: { get: async () => ({}) } };
  const fallback = async (): Promise<AgentCreateConfig> => ({ provider: "fallback/model" });
  const stepModels = missionHooks(WISCODES_QUICKPRESS_MISSION)?.stepModels;
  assert.ok(stepModels?.plan);
  const planned = await wiscodesQuickpressStepConfig("plan", WISCODES_QUICKPRESS_MISSION, profiles, fallback);
  assert.equal(planned.provider, `antigravity/${stepModels.plan}`);
  assert.deepEqual(await wiscodesQuickpressStepConfig("plan", "other", profiles, fallback), { provider: "fallback/model" });
});

test("mission-models.ts, factory/manager.ts, factory/tick.ts, factory/phases.ts, factory/ship.ts, factory/seat-launch.ts and factory/pack-guard.ts quote no registered mission id, and the last five import no mission module", () => {
  for (const file of ["mission-models.ts", "factory/manager.ts", "factory/tick.ts", "factory/phases.ts", "factory/ship.ts", "factory/seat-launch.ts", "factory/pack-guard.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    for (const mission of REGISTERED) assert.ok(!source.includes(mission), `${file} quotes ${mission}`);
    if (file === "factory/tick.ts" || file === "factory/phases.ts" || file === "factory/ship.ts" || file === "factory/seat-launch.ts" || file === "factory/pack-guard.ts") assert.ok(!/from "(\.\.?\/)+quickpress-rea-/.test(source), `${file} imports the mission module`);
  }
});

test("missionHooks: the first mission carries every factory hook, the second only seat lines, others none", () => {
  const first = missionHooks(QUICKPRESS_REA_MISSION);
  for (const name of ["seatLines", "proofGuard", "startGate", "onQaTurnEnded", "noteQaSpawn", "setupWorktree"] as const) {
    assert.equal(typeof first?.[name], "function", name);
  }
  assert.ok(first?.setupWhat && !first.setupWhat.toLowerCase().includes("quickpress"));
  const second = missionHooks(WISCODES_QUICKPRESS_MISSION);
  assert.equal(typeof second?.seatLines, "function");
  for (const name of ["proofGuard", "startGate", "onQaTurnEnded", "noteQaSpawn", "setupWorktree", "setupWhat"] as const) {
    assert.equal(second?.[name], undefined, name);
  }
  assert.equal(missionHooks("other"), null);
});

test("missionHooks: seatLines give what the mission module gives for each seat", () => {
  for (const mission of REGISTERED) {
    for (const seat of ["builder", "qa", "reviewer"]) {
      const slice = sliceOf(mission);
      assert.deepEqual(missionHooks(mission)?.seatLines?.(slice, seat, false), quickpressSeatLines(slice, seat, false), `${mission} ${seat}`);
    }
  }
  assert.ok((missionHooks(WISCODES_QUICKPRESS_MISSION)?.seatLines?.(sliceOf(WISCODES_QUICKPRESS_MISSION), "builder", false) ?? []).length > 0);
});

test("missionHooks: only the second mission carries a Review round 2 provider", () => {
  assert.equal(missionHooks(WISCODES_QUICKPRESS_MISSION)?.reviewR2Provider, "antigravity/gemini-helium");
  assert.equal(missionHooks(QUICKPRESS_REA_MISSION)?.reviewR2Provider, undefined);
  assert.equal(missionHooks("other")?.reviewR2Provider, undefined);
});

test("missionHooks: setupWorktree does nothing on a worktree that is missing", () => {
  const hooks = missionHooks(QUICKPRESS_REA_MISSION);
  assert.doesNotThrow(() =>
    hooks?.setupWorktree?.({ root: "/nonexistent-root", slice: sliceOf(QUICKPRESS_REA_MISSION), worktree: "/nonexistent-worktree", isolated: false, source: undefined, deps: true, maxFixes: true }),
  );
  assert.equal(existsSync("/nonexistent-worktree"), false);
});

test("missionHooks: the first mission carries every scout and ship hook, the second only the self-gating ones, others none", () => {
  const selfGating = ["isScout", "usesBuildSeat", "scoutPackProblems", "filterTestFailures", "reviewGate"] as const;
  const first = missionHooks(QUICKPRESS_REA_MISSION);
  for (const name of [...selfGating, "maxFixes"] as const) assert.equal(typeof first?.[name], "function", name);
  assert.equal(first?.keepDeadFix, true);
  assert.equal(first?.maxFixes?.("/nonexistent-root"), 0);
  const second = missionHooks(WISCODES_QUICKPRESS_MISSION);
  for (const name of selfGating) assert.equal(typeof second?.[name], "function", name);
  assert.equal(second?.maxFixes, undefined);
  assert.equal(second?.keepDeadFix, undefined);
});

test("missionHooks: scoutPackProblems on a real scout resolves no problems for a no-gap proof without running the guard, else reports pack problems", async () => {
  // Arrange a real scout: the slice's state.md says `kind: scout`, so the hook gets past its own isScout check.
  const root = mkdtempSync(join(tmpdir(), "scout-hooks-"));
  try {
    const dir = sliceDir(root, QUICKPRESS_REA_MISSION, "s-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.md"), "---\nkind: scout\n---\n");
    const hooks = missionHooks(QUICKPRESS_REA_MISSION);
    assert.equal(hooks?.isScout?.(root, sliceOf(QUICKPRESS_REA_MISSION)), true);
    let guardRuns = 0;
    const packGuard = new Proxy({}, { get: () => () => guardRuns++ }) as never;
    const noGap = { ...sliceOf(QUICKPRESS_REA_MISSION), proof: "- no-gap: the behaviour is already covered" } as FactorySlice;
    assert.deepEqual(await hooks?.scoutPackProblems?.(root, noGap, packGuard), []);
    assert.equal(guardRuns, 0);
    // Without the no-gap line the same scout has an evidence pack to check, and this one has none.
    const problems = await hooks?.scoutPackProblems?.(root, { ...sliceOf(QUICKPRESS_REA_MISSION), proof: "" } as FactorySlice, packGuard);
    assert.ok(Array.isArray(problems) && problems.length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
