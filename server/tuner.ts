// Auto-tuner (see CONTEXT.md, "Auto-tuner"): reads a repo's merged stories and its tuner file and returns at most one action.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MEMORY_DIR } from "./memory";
import { parseFrontmatter } from "./plan-render";
import type { TelemetryRow } from "./context-telemetry";
import { median, type StoryInput } from "./repo-targets";
import { storyActuals, type StoryNumbers } from "./story-targets";
import { setTuning, tunableFor, tuningProblem } from "./tuning";

export const TUNER_FILE = join(MEMORY_DIR, "tuner.json");

// Window stories needed since the last change before the tuner acts.
export const MIN_STORIES = 12;

// A metric is "consistently over" when at least this many of the window's values are above 1 and their median is at least MIN_GAP.
const MIN_OVER = 8;
export const MIN_GAP = 1.1;

// What a trial is judged against: the stories it started from. Cost is null when no story has telemetry.
export type Baseline = { successShare: number; medianCost: number | null; meanRounds: number };

// An open trial: one setting moved from `from` to `to` at `at`.
export type Trial = { key: string; from: number; to: number; at: string; baseline: Baseline };

// A key and direction the tuner may not try again, from the rollback at `at`.
export type Block = { key: string; direction: 1 | -1; at: string };

export type TunerState = { trial: Trial | null; blocked: Block[]; lastAt: string | null };

// Stories that must merge after a rollback before its key and direction may be tried again.
export const BLOCK_STORIES = 24;

// What the tuner wants done now. `drop` ends a trial whose setting was edited by hand; the rest is as it reads.
export type TuneAction =
  | { kind: "none" }
  | { kind: "start"; key: string; from: number; to: number; why: string; baseline: Baseline }
  | { kind: "keep"; key: string }
  | { kind: "rollback"; key: string; from: number; to: number; why: string; blocked: Block[] }
  | { kind: "drop"; key: string };

type Metric = keyof StoryNumbers;

// Per metric, the settings to nudge when it runs over, first match wins. `direction` is in steps (int tunables only).
export const NUDGES: Record<Metric, Array<{ key: string; direction: 1 | -1 }>> = {
  costUsd: [{ key: "contextAct.implement", direction: -1 }, { key: "implementCycles", direction: -1 }, { key: "reviewRounds", direction: -1 }],
  minutes: [{ key: "implementCycles", direction: -1 }, { key: "reviewRounds", direction: -1 }],
  reviewRounds: [{ key: "implementCycles", direction: 1 }, { key: "contextAct.review", direction: 1 }],
  fixAttempts: [{ key: "contextAct.implement", direction: 1 }, { key: "implementCycles", direction: 1 }],
};

// Non-holdout merged stories, oldest first. Holdout stories run on defaults, so they are not counted or compared.
export function windowStories(stories: StoryInput[]): StoryInput[] {
  return stories
    .filter((story) => Number.isFinite(Date.parse(story.mergedAt)) && parseFrontmatter(story.text).meta.memory_arm !== "holdout")
    .sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
}

// Window stories merged after `at`; no `at` counts them all.
function since(stories: StoryInput[], at: string | null): StoryInput[] {
  return at === null ? stories : stories.filter((story) => Date.parse(story.mergedAt) > Date.parse(at));
}

// A story's `variance` frontmatter, or an empty object when it is missing, `null` or not JSON.
function varianceOf(story: StoryInput): Partial<Record<Metric, number | null>> {
  try {
    const value = JSON.parse(parseFrontmatter(story.text).meta.variance ?? "null");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

export function baselineOf(stories: StoryInput[], rows: TelemetryRow[]): Baseline {
  const actuals = stories.map((story) => storyActuals(story, rows));
  const costs = actuals.map((a) => a.costUsd).filter((c): c is number => c !== null);
  return {
    successShare: actuals.filter((a) => a.reviewRounds === 1 && a.fixAttempts === 0).length / actuals.length,
    medianCost: costs.length ? median(costs) : null,
    meanRounds: actuals.reduce((sum, a) => sum + (a.reviewRounds ?? 0), 0) / actuals.length,
  };
}

// Blocks that fewer than 24 window stories have merged after.
function liveBlocks(blocked: Block[], window: StoryInput[]): Block[] {
  return blocked.filter((b) => since(window, b.at).length < BLOCK_STORIES);
}

// An open trial is kept, rolled back, dropped or left running; it never starts a second change.
function judgeTrial(state: TunerState, trial: Trial, window: StoryInput[], rows: TelemetryRow[], overrides: Record<string, number | string>): TuneAction {
  if (overrides[trial.key] !== trial.to) return { kind: "drop", key: trial.key };
  const after = since(window, trial.at);
  if (after.length < MIN_STORIES) return { kind: "none" };
  const now = baselineOf(after.slice(0, MIN_STORIES), rows);
  const base = trial.baseline;
  const cheaper = now.medianCost !== null && base.medianCost !== null && now.medianCost < base.medianCost;
  if (now.successShare >= base.successShare && (cheaper || now.meanRounds < base.meanRounds)) return { kind: "keep", key: trial.key };
  const why = `${trial.key} trial: success ${now.successShare} against ${base.successShare}, median cost ${now.medianCost} against ${base.medianCost}, mean rounds ${now.meanRounds} against ${base.meanRounds}`;
  return { kind: "rollback", key: trial.key, from: trial.to, to: trial.from, why, blocked: liveBlocks(state.blocked, window) };
}

// `overrides` are the repo's tuned values (`readTuning`); a setting not in it is at its default.
export function planTune(stories: StoryInput[], state: TunerState, rows: TelemetryRow[] = [], overrides: Record<string, number | string> = {}): TuneAction {
  if (state.trial) return judgeTrial(state, state.trial, windowStories(stories), rows, overrides);
  const fresh = since(windowStories(stories), state.lastAt);
  if (fresh.length < MIN_STORIES) return { kind: "none" };
  const sample = fresh.slice(-MIN_STORIES);
  const variances = sample.map(varianceOf);

  // The metric furthest over its expected value, among those that are consistently over.
  let worst: { metric: Metric; gap: number } | null = null;
  for (const metric of Object.keys(NUDGES) as Metric[]) {
    const values = variances.map((v) => v[metric]).filter((v): v is number => typeof v === "number");
    const gap = values.length ? median(values) : 0;
    if (values.filter((v) => v > 1).length >= MIN_OVER && gap >= MIN_GAP && (!worst || gap > worst.gap)) worst = { metric, gap };
  }
  if (!worst) return { kind: "none" };

  const blocked = liveBlocks(state.blocked, windowStories(stories));
  for (const { key, direction } of NUDGES[worst.metric]) {
    const tunable = tunableFor(key);
    if (tunable?.kind !== "int" || blocked.some((b) => b.key === key && b.direction === direction)) continue;
    const current = overrides[key];
    const from = typeof current === "number" ? current : tunable.default;
    const to = from + direction * tunable.step;
    if (tuningProblem(key, to)) continue;
    return { kind: "start", key, from, to, why: `${worst.metric} median ${worst.gap} over ${sample.length} stories`, baseline: baselineOf(sample, rows) };
  }
  return { kind: "none" };
}

// Does what `planTune` chose. A start and a rollback move the setting through `setTuning` and count as a change (`lastAt`);
// a keep or a drop only ends the trial.
export function applyTune(root: string, action: TuneAction, state: TunerState, now: string): void {
  if (action.kind === "start") {
    setTuning(root, action.key, action.to, action.why, now);
    writeTuner(root, { ...state, trial: { key: action.key, from: action.from, to: action.to, at: now, baseline: action.baseline }, lastAt: now });
  } else if (action.kind === "rollback") {
    setTuning(root, action.key, action.to, action.why, now);
    writeTuner(root, { trial: null, blocked: [...action.blocked, { key: action.key, direction: action.from < action.to ? -1 : 1, at: now }], lastAt: now });
  } else if (action.kind === "drop") {
    console.warn(`tuner: ${action.key} was changed by hand during a trial; trial dropped without a rollback`);
    writeTuner(root, { ...state, trial: null });
  } else if (action.kind === "keep") {
    writeTuner(root, { ...state, trial: null });
  }
}

// The tuner file, or empty state when it is missing or not in shape.
export function readTuner(root: string): TunerState {
  const empty: TunerState = { trial: null, blocked: [], lastAt: null };
  const file = join(root, TUNER_FILE);
  if (!existsSync(file)) return empty;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Record<keyof TunerState, unknown>> | null;
    if (typeof raw !== "object" || raw === null) return empty;
    const trial = raw.trial as Trial | null;
    const validTrial = typeof trial === "object" && trial !== null && typeof trial.key === "string" && typeof trial.from === "number" && typeof trial.to === "number" && typeof trial.at === "string" && typeof trial.baseline === "object" && trial.baseline !== null;
    return {
      trial: validTrial ? trial : null,
      blocked: Array.isArray(raw.blocked)
        ? (raw.blocked as Block[]).filter((b) => typeof b?.key === "string" && (b.direction === 1 || b.direction === -1) && typeof b.at === "string")
        : [],
      lastAt: typeof raw.lastAt === "string" ? raw.lastAt : null,
    };
  } catch {
    return empty;
  }
}

export function writeTuner(root: string, state: TunerState): void {
  const file = join(root, TUNER_FILE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}
