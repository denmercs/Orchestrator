// The model a factory seat spawned by spawn-factory-seat.mjs starts on. quickpress-rea reads it from the mission's own
// `.harness/factory/missions/quickpress-rea/pipeline.json` (seats, else steps) and refuses anything outside the allowed
// models (Kiro Opus and Sonnet, Cursor Gemini 4 Neon and Composer 2.5 with medium thinking, or equivalent Antigravity
// models in full-access mode); every other mission keeps the script's built-in table. Cursor models need medium
// thinking; Kiro has no thinking setting; Antigravity defaults to full-access mode.
// Keep in step with server/mission-models.ts.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const PINNED_MISSIONS = new Set(["quickpress-rea"]);
export const ALLOWED_MODELS = [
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
];
export const REQUIRED_THINKING = "medium";
const isCursor = (provider) => provider.split("/")[0] === "cursor";
const isAntigravity = (provider) => provider.split("/")[0] === "antigravity";

const DEFAULT_PROVIDERS = { qa: "cursor/composer-2.5", builder: "cursor/composer-2.5", reviewer: "cursor/grok-4.7" };

const entry = (value) =>
  value && typeof value === "object" && typeof value.provider === "string" && value.provider.trim()
    ? {
        provider: value.provider.trim(),
        ...(typeof value.thinkingOptionId === "string" ? { thinkingOptionId: value.thinkingOptionId } : {}),
        ...(typeof value.modeId === "string" ? { modeId: value.modeId } : {}),
      }
    : undefined;

// { provider, thinkingOptionId? } for the seat, or { refused } when a pinned mission's seat would start on a wrong model.
export function seatModel(repoRoot, mission, seat) {
  if (!PINNED_MISSIONS.has(mission)) return { provider: DEFAULT_PROVIDERS[seat] ?? "cursor/composer-2.5" };
  const file = join(repoRoot, ".harness", "factory", "missions", mission, "pipeline.json");
  if (!existsSync(file)) return { refused: `${mission} has no ${file}` };
  let pipeline;
  try {
    pipeline = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch (error) {
    return { refused: `${mission} pipeline.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const steps = pipeline?.steps ?? {};
  const picked =
    entry(pipeline?.seats?.[seat]) ??
    (seat === "reviewer" ? (entry(steps.review) ?? entry(steps.plan)) : (entry(steps.implement) ?? entry(steps.fix)));
  if (!picked) return { refused: `${mission} pipeline.json sets no model for seat ${seat}` };
  if (!ALLOWED_MODELS.includes(picked.provider)) {
    return { refused: `${mission} seat ${seat}: model ${picked.provider} is not allowed (only ${ALLOWED_MODELS.join(" or ")})` };
  }
  if (isAntigravity(picked.provider)) {
    return {
      provider: picked.provider,
      modeId: picked.modeId ?? "full-access",
      ...(picked.thinkingOptionId ? { thinkingOptionId: picked.thinkingOptionId } : {}),
    };
  }
  if (!isCursor(picked.provider)) return { provider: picked.provider, ...(picked.modeId ? { modeId: picked.modeId } : {}) };
  const thinkingOptionId = picked.thinkingOptionId ?? REQUIRED_THINKING;
  if (thinkingOptionId !== REQUIRED_THINKING) {
    return { refused: `${mission} seat ${seat}: ${picked.provider} has thinking ${thinkingOptionId}, not ${REQUIRED_THINKING}` };
  }
  return { provider: picked.provider, thinkingOptionId };
}
