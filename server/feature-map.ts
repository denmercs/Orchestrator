import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkFeatureMap, parseFeatureMap, planFeatureIds, type FeatureVerdict } from "../shared/feature-map";
import { REPO_PIPELINE_FILE, featureMapOf, parseRepoPipeline, uiGlobsOf } from "../shared/repo-pipeline";
import { isUiStory } from "../shared/runtime-evidence";
import { storyPaths } from "./runtime-evidence";

export type FeatureMapExtra = { featureMap?: { path: string; ids: string[] }; featureCheck?: FeatureVerdict };

// What a step's prompt needs about the feature map, for stories whose plan has `**Feature:**` cards (nothing otherwise).
// Implement: the map path and the card ids. Review: the verdict on the map against the worktree.
export async function prepareFeatureMap(
  worktree: string,
  step: string,
  options: { base: string; state: string },
): Promise<FeatureMapExtra> {
  if (step !== "implement" && step !== "review") return {};
  const ids = planFeatureIds(options.state);
  if (ids.length === 0) return {};
  const file = join(worktree, REPO_PIPELINE_FILE);
  const override = existsSync(file) ? parseRepoPipeline(readFileSync(file, "utf8")).override : null;
  const path = featureMapOf(override);
  if (step === "implement") return { featureMap: { path, ids } };
  const mapFile = join(worktree, path);
  const rows = existsSync(mapFile) ? parseFeatureMap(readFileSync(mapFile, "utf8")) : null;
  const featureCheck = checkFeatureMap(rows, ids, {
    exists: (specFile) => existsSync(join(worktree, specFile)),
    ui: isUiStory(storyPaths(worktree, options.base), uiGlobsOf(override)),
  });
  return featureCheck ? { featureCheck } : {};
}

// A failed prepareFeatureMap must not pass silently: Review gets a failing verdict naming the error, any other step none.
export function featureMapFailure(step: string, error: unknown): FeatureMapExtra {
  const message = error instanceof Error ? error.message : String(error);
  console.warn("orchestrator: feature map", message);
  return step === "review" ? { featureCheck: { status: "fail", reasons: [`the feature map could not be checked: ${message}`] } } : {};
}
