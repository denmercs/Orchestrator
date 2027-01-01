import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { AgentCreateConfig } from "../shared/agent-runner";
import { wiscodesQuickpressStepConfig } from "./factory-manager";
import { missionHooks, QUICKPRESS_REA_MISSION, WISCODES_QUICKPRESS_MISSION } from "./mission-hooks";
import { missionModelsApply } from "./mission-models";
import { quickpressSeatLines } from "./quickpress-rea-factory";
import type { FactorySlice } from "../shared/factory";

const sliceOf = (mission: string): FactorySlice =>
  ({ id: "s-1", mission, spec: "", state: { kind: "slice", phase: "build", worktree: "", run: true } }) as unknown as FactorySlice;

const REGISTERED = [QUICKPRESS_REA_MISSION, WISCODES_QUICKPRESS_MISSION];

test("missionHooks: both registered missions take their models from pipeline.json; others have no hooks", () => {
  for (const mission of REGISTERED) assert.equal(missionHooks(mission)?.modelsFromPipeline, true);
  for (const mission of ["other", "toString", "", null, undefined]) assert.equal(missionHooks(mission), null);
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

test("mission-models.ts, factory-manager.ts and factory-tick.ts quote no registered mission id and factory-tick.ts imports no mission module", () => {
  for (const file of ["mission-models.ts", "factory-manager.ts", "factory-tick.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    for (const mission of REGISTERED) assert.ok(!source.includes(mission), `${file} quotes ${mission}`);
    if (file === "factory-tick.ts") assert.ok(!/from "\.\/quickpress-rea-factory"/.test(source), `${file} imports the mission module`);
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

test("missionHooks: setupWorktree does nothing on a worktree that is missing", () => {
  const hooks = missionHooks(QUICKPRESS_REA_MISSION);
  assert.doesNotThrow(() =>
    hooks?.setupWorktree?.({ root: "/nonexistent-root", slice: sliceOf(QUICKPRESS_REA_MISSION), worktree: "/nonexistent-worktree", isolated: false, source: undefined, deps: true, maxFixes: true }),
  );
  assert.equal(existsSync("/nonexistent-worktree"), false);
});
