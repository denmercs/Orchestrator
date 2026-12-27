import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { materializeProfile, type AgentCreateConfig, type AgentProfile } from "../shared/agent-runner";
import type { LoopStep } from "../shared/story-method";
import { factoryDir } from "./factory-layout";

// Missions whose every seat and step model comes from the mission's own `pipeline.json` (steps and seats), never from
// the Orchestrator, Hearthplay or product-repo defaults (Cursor Opus for Plan, Grok for Review, Claude Opus managers).
export const QUICKPRESS_REA_MISSION = "quickpress-rea";
export const WISCODES_QUICKPRESS_MISSION = "wiscodes-quickpress";

// The models a quickpress-rea seat may start on. Den, 2026-12-16: QuickPress work moves to Kiro (Claude Opus thinks,
// Sonnet builds) after Cursor's plan ran out; the Cursor pair stays allowed for a pipeline.json that still names it.
// Den, 2026-12-18: equivalent Antigravity models are also allowed, running unattended in `full-access` mode with no
// Cursor `fast` or Kiro `auto_accept` settings. Cursor models run with medium thinking and fast mode off.
export const QUICKPRESS_REA_ALLOWED_MODELS = [
  "kiro/claude-opus-5.5",
  "kiro/claude-sonnet-5.5",
  "cursor/gemini-4-neon",
  "cursor/composer-2.5",
  "antigravity/gemini-4-neon",
  "antigravity/gemini-4-carbon",
  "antigravity/gemini-helium",
  "antigravity/gemini-pro-orchestrator-neon",
  "antigravity/claude-opus-5-5",
  "antigravity/claude-sonnet-5-5",
] as const;
export const QUICKPRESS_REA_THINKING = "medium";

// Steps that think (Plan, Diagnose, Review); every other step runs the mission's build model.
const DEEP_STEPS: ReadonlySet<LoopStep> = new Set<LoopStep>(["plan", "diagnose", "review"]);

type ModelEntry = { provider: string; thinkingOptionId?: string; modeId?: string };
export type MissionPipeline = { steps: Partial<Record<string, ModelEntry>>; seats: Partial<Record<string, ModelEntry>> };

export const missionModelsApply = (mission: string | null | undefined) =>
  mission === QUICKPRESS_REA_MISSION || mission === WISCODES_QUICKPRESS_MISSION;

export const missionPipelineFile = (root: string, mission: string) => join(factoryDir(root), "missions", mission, "pipeline.json");

const entryOf = (value: unknown): ModelEntry | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.provider !== "string" || !row.provider.trim()) return undefined;
  return {
    provider: row.provider.trim(),
    ...(typeof row.thinkingOptionId === "string" ? { thinkingOptionId: row.thinkingOptionId } : {}),
    ...(typeof row.modeId === "string" ? { modeId: row.modeId } : {}),
  };
};

const entriesOf = (value: unknown): Partial<Record<string, ModelEntry>> => {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
      const entry = entryOf(item);
      return entry ? [[key, entry]] : [];
    }),
  );
};

// The mission's `pipeline.json` (steps and seats), or null when it is missing or broken.
export function readMissionPipeline(root: string, mission: string): MissionPipeline | null {
  const file = missionPipelineFile(root, mission);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as Record<string, unknown>;
    return { steps: entriesOf(parsed.steps), seats: entriesOf(parsed.seats) };
  } catch {
    return null;
  }
}

// The entry for a loop step: its own, else Plan's (or Review's) for a thinking step, else Implement's for a build step.
function stepEntry(pipeline: MissionPipeline, step: LoopStep): ModelEntry | undefined {
  const { steps } = pipeline;
  if (steps[step]) return steps[step];
  return DEEP_STEPS.has(step) ? (steps.plan ?? steps.review) : (steps.implement ?? steps.fix);
}

// The entry for a factory seat role: its own, else Review's for the reviewer and Implement's for every other seat.
function seatEntry(pipeline: MissionPipeline, role: string): ModelEntry | undefined {
  if (pipeline.seats[role]) return pipeline.seats[role];
  return role === "reviewer" ? stepEntry(pipeline, "review") : stepEntry(pipeline, "implement");
}

// The create config for an entry: the Paseo profile on the same provider and model (its mode, thinking and features),
// with the entry's own thinking or mode on top. On Cursor, thinking defaults to medium and fast mode is always off.
function entryConfig(entry: ModelEntry, profiles: AgentProfile[]): AgentCreateConfig {
  const [provider, ...rest] = entry.provider.split("/");
  const model = rest.join("/");
  const profile = profiles.find((item) => item.provider === provider && (item.model ?? "") === model);
  const base: AgentCreateConfig = profile ? materializeProfile(profile) : { provider: entry.provider };
  // Antigravity has no `auto_accept` feature and runs unattended in `full-access` mode. Only set thinkingOptionId when
  // specified (for example, `gemini-pro-orchestrator-neon` has no thinking options).
  if (provider === "antigravity") {
    const thinkingOptionId = entry.thinkingOptionId ?? base.thinkingOptionId;
    return {
      ...base,
      provider: entry.provider,
      modeId: entry.modeId ?? base.modeId ?? "full-access",
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    };
  }
  if (provider === "kiro") {
    const thinkingOptionId = entry.thinkingOptionId ?? base.thinkingOptionId;
    return {
      ...base,
      provider: entry.provider,
      ...(entry.modeId ? { modeId: entry.modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      featureValues: { ...(base.featureValues ?? {}), auto_accept: true },
    };
  }
  if (provider === "claude") {
    const thinkingOptionId = entry.thinkingOptionId ?? base.thinkingOptionId;
    return {
      ...base,
      provider: entry.provider,
      modeId: entry.modeId ?? base.modeId ?? "auto",
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    };
  }
  if (provider !== "cursor") {
    const thinkingOptionId = entry.thinkingOptionId ?? base.thinkingOptionId;
    return {
      ...base,
      provider: entry.provider,
      ...(entry.modeId ? { modeId: entry.modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    };
  }
  const thinkingOptionId = entry.thinkingOptionId ?? base.thinkingOptionId ?? QUICKPRESS_REA_THINKING;
  return {
    ...base,
    provider: entry.provider,
    ...(entry.modeId ? { modeId: entry.modeId } : {}),
    thinkingOptionId,
    featureValues: { ...(base.featureValues ?? {}), fast: "false" },
  };
}

export type MissionModel = { config: AgentCreateConfig } | { refused: string };

// Why a quickpress-rea seat must not start on `config`, or null when it may: an allowed model, and on Cursor medium
// thinking, fast off.
export function missionModelRefusal(config: AgentCreateConfig | null | undefined): string | null {
  if (!config) return "no model resolved from the mission's pipeline.json";
  if (!(QUICKPRESS_REA_ALLOWED_MODELS as readonly string[]).includes(config.provider)) {
    return `model ${config.provider} is not allowed (only ${QUICKPRESS_REA_ALLOWED_MODELS.join(" or ")})`;
  }
  if (config.provider.split("/")[0] !== "cursor") return null;
  if (config.thinkingOptionId !== QUICKPRESS_REA_THINKING) {
    return `${config.provider} has thinking ${config.thinkingOptionId ?? "unset"}, not ${QUICKPRESS_REA_THINKING}`;
  }
  const fast = config.featureValues?.fast;
  if (fast === true || String(fast).toLowerCase() === "true") return `${config.provider} has fast mode on`;
  return null;
}

function resolved(entry: ModelEntry | undefined, profiles: AgentProfile[], what: string, mission: string): MissionModel {
  if (!entry) return { refused: `${mission} pipeline.json sets no model for ${what}` };
  const config = entryConfig(entry, profiles);
  const refusal = missionModelRefusal(config);
  return refusal ? { refused: `${mission} ${what}: ${refusal}` } : { config };
}

// A loop step's model on a mission whose models come from its pipeline.json, or null for any other mission (the caller
// keeps its own config). A missing or broken file, or a model outside the allowed set, is a refusal, never a fallback.
export function missionStepModel(root: string, mission: string | null | undefined, step: LoopStep, profiles: AgentProfile[]): MissionModel | null {
  if (!mission || !missionModelsApply(mission)) return null;
  const pipeline = readMissionPipeline(root, mission);
  if (!pipeline) return { refused: `${mission} has no readable ${missionPipelineFile(root, mission)}` };
  return resolved(stepEntry(pipeline, step), profiles, `step ${step}`, mission);
}

// The models the mission's own manager starts on when its models come from pipeline.json: its `manager` seat, else
// Plan's (a factory manager never runs on Sonnet, so the build model is never the default); null for any other mission
// or a pipeline with neither.
export function missionManagerModels(root: string, mission: string | null | undefined): { provider: string; modeId?: string }[] | null {
  if (!mission || !missionModelsApply(mission)) return null;
  const pipeline = readMissionPipeline(root, mission);
  const entry = pipeline?.seats.manager ?? pipeline?.steps.plan;
  if (!entry) return null;
  const prefix = entry.provider.split("/")[0];
  const modeId = entry.modeId ?? (prefix === "antigravity" ? "full-access" : prefix === "claude" ? "auto" : undefined);
  return [{ provider: entry.provider, ...(modeId ? { modeId } : {}) }];
}

// A factory seat's model (qa, builder, design, reviewer) on such a mission, or null for any other mission.
export function missionSeatModel(root: string, mission: string | null | undefined, role: string, profiles: AgentProfile[]): MissionModel | null {
  if (!mission || !missionModelsApply(mission)) return null;
  const pipeline = readMissionPipeline(root, mission);
  if (!pipeline) return { refused: `${mission} has no readable ${missionPipelineFile(root, mission)}` };
  return resolved(seatEntry(pipeline, role), profiles, `seat ${role}`, mission);
}

// The last check before a seat on such a mission starts: throws (and logs) when its config is not an allowed model.
export function guardMissionSeat(mission: string | null | undefined, config: AgentCreateConfig, what: string): void {
  if (!missionModelsApply(mission)) return;
  const refusal = missionModelRefusal(config);
  if (!refusal) return;
  const message = `orchestrator: refused to start ${mission} ${what}: ${refusal}`;
  console.warn(message);
  throw new Error(message);
}
