import type { LoopStep } from "../shared/story-method";

// The one seam for mission-specific factory code. Factory code asks `missionHooks(mission)` and never compares a
// mission name; the registration lines below are the only place outside a mission's own module that name one.
export type MissionHooks = {
  // Every seat and step model comes from the mission's own `pipeline.json`, never from the Orchestrator, Hearthplay or
  // product-repo defaults (Cursor Opus for Plan, Grok for Review, Claude Opus managers).
  modelsFromPipeline?: true;
  // Antigravity model per loop step when the mission has no `pipeline.json`; a step not listed keeps the caller's config.
  stepModels?: Partial<Record<LoopStep, string>>;
};

export const QUICKPRESS_REA_MISSION = "quickpress-rea";
export const WISCODES_QUICKPRESS_MISSION = "wiscodes-quickpress";

const MISSION_HOOKS: Readonly<Record<string, MissionHooks>> = {
  [QUICKPRESS_REA_MISSION]: { modelsFromPipeline: true },
  [WISCODES_QUICKPRESS_MISSION]: {
    modelsFromPipeline: true,
    stepModels: {
      plan: "claude-opus-5-5",
      review: "gemini-4-neon",
      implement: "gemini-helium",
      fix: "gemini-helium",
      diagnose: "gemini-helium",
    },
  },
};

export const missionHooks = (mission: string | null | undefined): MissionHooks | null =>
  mission && Object.hasOwn(MISSION_HOOKS, mission) ? MISSION_HOOKS[mission] : null;
