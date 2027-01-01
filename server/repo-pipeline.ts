import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { PipelineConfig, RepoPipelineErrorEntry, ReviewMode } from "../shared/pipeline";
import { REPO_PIPELINE_FILE, applyRepoPipeline, autoMergeOf, expectedResultOf, knownMistakesOf, lintOf, parseRepoPipeline, relatedStoryOf, reviewModeOf, secondReviewOf, SC7_PHASE_LINE, subtractLineOf, type RepoSecondReview } from "../shared/repo-pipeline";

// The repo's own Fix CI limit from `.orchestrator/pipeline.json`, or null when it sets none (or the file is
// missing or broken). The CI watch uses this first, then the host setting.
export function repoMaxFixes(cwd: string | null): number | null {
  if (!cwd) return null;
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return null;
  const { override } = parseRepoPipeline(readFileSync(file, "utf8"));
  return override?.maxFixes ?? null;
}

// The host config with the repo's `.orchestrator/pipeline.json` applied. A story's worktree is a checkout
// of the repo, so the committed file is there. A missing or broken file leaves the host config as is.
export function repoPipelineConfig(config: PipelineConfig, cwd: string | null): PipelineConfig {
  if (!cwd) return config;
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return config;
  const { override, error } = parseRepoPipeline(readFileSync(file, "utf8"));
  if (error) console.warn("orchestrator: ignoring", file, error);
  return applyRepoPipeline(config, override);
}

// The repo's `"reviewMode"` from `.orchestrator/pipeline.json`: "full" when it sets none, or the file is missing or
// broken, so only a repo that opts in gets the light Review.
export function repoReviewMode(cwd: string | null): ReviewMode {
  if (!cwd) return "full";
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return "full";
  return reviewModeOf(parseRepoPipeline(readFileSync(file, "utf8")).override);
}

// The repo's `"knownMistakes"` from `.orchestrator/pipeline.json`: true when it sets none, or the file is missing or
// broken, so only a repo that opts out loses the Known mistakes section.
export function repoKnownMistakes(cwd: string | null): boolean {
  if (!cwd) return true;
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return true;
  return knownMistakesOf(parseRepoPipeline(readFileSync(file, "utf8")).override);
}

// The repo's `"autoMerge"` from `.orchestrator/pipeline.json`: false when it sets none, or the file is missing or
// broken, so only a repo that opts in has its green story PRs merged for it.
export function repoAutoMerge(cwd: string | null): boolean {
  if (!cwd) return false;
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return false;
  return autoMergeOf(parseRepoPipeline(readFileSync(file, "utf8")).override);
}

// The repo's `"expectedResult"` from `.orchestrator/pipeline.json`: true when it sets none, or the file is missing or
// broken, so only a repo that opts out loses the Expected result block.
export function repoExpectedResult(cwd: string | null): boolean {
  if (!cwd) return true;
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return true;
  return expectedResultOf(parseRepoPipeline(readFileSync(file, "utf8")).override);
}

// The repo's `"relatedStory"` from `.orchestrator/pipeline.json`: true when it sets none, or the file is missing or
// broken, so only a repo that opts out loses the related story block.
export function repoRelatedStory(cwd: string | null): boolean {
  if (!cwd) return true;
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return true;
  return relatedStoryOf(parseRepoPipeline(readFileSync(file, "utf8")).override);
}

// The repo's `"subtractLine"` from `.orchestrator/pipeline.json`: SC7_PHASE_LINE when it sets none, or the file is
// missing or broken. 0 is the repo's own choice to turn the subtraction gate off.
export function repoSubtractLine(cwd: string | null): number {
  if (!cwd) return SC7_PHASE_LINE;
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return SC7_PHASE_LINE;
  return subtractLineOf(parseRepoPipeline(readFileSync(file, "utf8")).override);
}

// The repo's `"lint"` command from `.orchestrator/pipeline.json`: null when it sets none, or the file is missing or broken.
export function repoLint(cwd: string | null): string | null {
  if (!cwd) return null;
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return null;
  return lintOf(parseRepoPipeline(readFileSync(file, "utf8")).override);
}

// One repo whose `.orchestrator/pipeline.json` is ignored: the repo's folder name, the file's path and why.
export type RepoPipelineError = RepoPipelineErrorEntry;

// Why the repo's `.orchestrator/pipeline.json` is ignored, or null when it is good, empty or missing.
export function repoPipelineError(cwd: string): RepoPipelineError | null {
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return null;
  let error: string | null;
  try {
    error = parseRepoPipeline(readFileSync(file, "utf8")).error;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return error ? { repo: basename(cwd), file, error } : null;
}

// The broken pipeline files among these repo roots, one entry per root however often it is listed.
export function repoPipelineErrors(roots: readonly string[]): RepoPipelineError[] {
  const found: RepoPipelineError[] = [];
  for (const root of new Set(roots)) {
    const entry = repoPipelineError(root);
    if (entry) found.push(entry);
  }
  return found;
}

// The repo's `"secondReview"` block from `.orchestrator/pipeline.json`: null when it sets none, or the file is missing or broken.
export function repoSecondReview(cwd: string | null): RepoSecondReview | null {
  if (!cwd) return null;
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return null;
  return secondReviewOf(parseRepoPipeline(readFileSync(file, "utf8")).override);
}
