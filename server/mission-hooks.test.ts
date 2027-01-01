import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { AgentCreateConfig } from "../shared/agent-runner";
import { wiscodesQuickpressStepConfig } from "./factory-manager";
import { missionHooks, QUICKPRESS_REA_MISSION, WISCODES_QUICKPRESS_MISSION } from "./mission-hooks";
import { missionModelsApply } from "./mission-models";

const REGISTERED = [QUICKPRESS_REA_MISSION, WISCODES_QUICKPRESS_MISSION];

test("missionHooks: both registered missions take their models from pipeline.json; others have no hooks", () => {
  for (const mission of REGISTERED) assert.equal(missionHooks(mission)?.modelsFromPipeline, true);
  for (const mission of ["other", "toString", "", null, undefined]) assert.equal(missionHooks(mission), null);
});

test("missionModelsApply: true exactly for missions whose hooks set modelsFromPipeline", () => {
  for (const mission of [...REGISTERED, "other", null, undefined]) {
    assert.equal(missionModelsApply(mission), missionHooks(mission)?.modelsFromPipeline === true);
  }
  assert.equal(missionModelsApply(WISCODES_QUICKPRESS_MISSION), true);
  assert.equal(missionModelsApply("other"), false);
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

test("mission-models.ts and factory-manager.ts quote no registered mission id", () => {
  for (const file of ["mission-models.ts", "factory-manager.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    for (const mission of REGISTERED) assert.ok(!source.includes(mission), `${file} quotes ${mission}`);
  }
});
