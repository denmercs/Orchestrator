// Model routing: which story trials a neighbouring model on which step, and whether a trial earns promotion.
import { createHash } from "node:crypto";
import { materializeProfile, modelFamily, pickProfile, type AgentCreateConfig, type AgentProfile } from "../shared/agent-profiles";
import type { ProfileStep } from "../shared/initiative-loop";
import { readOutcome } from "../shared/story-outcome";
import type { StoryInput } from "./repo-targets";

export type RouteDir = "cheaper" | "stronger";
export type RouteTrial = { step: ProfileStep; dir: RouteDir };

const TRIAL_STEPS: readonly ProfileStep[] = ["plan", "implement", "review", "fix"];

// 40 of 100 buckets trial one step (10 each); the bucket's parity picks the direction, except Plan, which only
// trials cheaper (a stronger Plan can't be promoted). The key is `<initiative>/<story id>`, salted so the draw is
// independent of the holdout hash.
export function routeTrialFor(key: string): RouteTrial | null {
  const bucket = createHash("sha1").update(`route:${key}`).digest().readUInt32BE(0) % 100;
  if (bucket >= TRIAL_STEPS.length * 10) return null;
  const step = TRIAL_STEPS[Math.floor(bucket / 10)];
  return { step, dir: step === "plan" || bucket % 2 === 0 ? "cheaper" : "stronger" };
}

export const providerOf = (config: Pick<AgentCreateConfig, "provider">) => config.provider.split("/")[0];

// The built-in ladder, cheapest first per provider; the models are matched against host profiles by provider and model.
export const DEFAULT_ROUTE_MODELS: Record<string, string[]> = {
  claude: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
  cursor: ["composer-2.5", "grok-4.7", "claude-opus-5-5"],
};

// The host profile ids of the default ladder, cheapest first per provider. Models the host lacks are skipped.
export function defaultRouteLadder(profiles: AgentProfile[]): string[] {
  return Object.entries(DEFAULT_ROUTE_MODELS).flatMap(([provider, models]) =>
    models.flatMap((model) => profiles.find((p) => providerOf(p) === provider && p.model === model)?.id ?? []),
  );
}

// The ladder rung one step cheaper or stronger than the current config, among the rungs on the run's provider.
// Null at the ladder's end, when the config is off the ladder, or when the neighbour's family is `excludeFamily`.
export function neighbourFor(
  ladder: string[],
  profiles: AgentProfile[],
  current: AgentCreateConfig,
  dir: RouteDir,
  excludeFamily?: string,
): AgentProfile | null {
  const rungs = ladder
    .map((id) => pickProfile(profiles, id))
    .filter((p): p is AgentProfile => p !== null)
    .filter((p) => providerOf(materializeProfile(p)) === providerOf(current));
  const at = rungs.map((p) => materializeProfile(p).provider).indexOf(current.provider);
  if (at < 0) return null;
  const next = rungs[dir === "cheaper" ? at - 1 : at + 1] ?? null;
  if (next && excludeFamily !== undefined && modelFamily(materializeProfile(next)) === excludeFamily) return null;
  return next;
}

// What a trialled story records: the step, the direction, the neighbour's profile id and the config it replaced.
export type RouteRecord = { step: ProfileStep; dir: RouteDir; profile: string; from: string };

// The record `route_trial` holds as one-line JSON, or null when it is missing or not a record.
export function parseRouteRecord(text: string | undefined): RouteRecord | null {
  if (!text) return null;
  try {
    const r = JSON.parse(text) as Partial<RouteRecord> | null;
    const ok = r && TRIAL_STEPS.includes(r.step as ProfileStep) && (r.dir === "cheaper" || r.dir === "stronger") && typeof r.profile === "string" && typeof r.from === "string";
    return ok ? (r as RouteRecord) : null;
  } catch {
    return null;
  }
}

// The trial for `step` on a story: the neighbour's config and the record to write. A story that already
// holds a record keeps its profile (later rounds and restarts stay on the neighbour); otherwise the story's
// bucket decides. Null when the step isn't trialled or the ladder has no neighbour.
export function applyRouteTrial(input: {
  key: string;
  step: ProfileStep;
  current: AgentCreateConfig;
  ladder: string[];
  profiles: AgentProfile[];
  existing?: RouteRecord | null;
  excludeFamily?: string;
}): { config: AgentCreateConfig; record: RouteRecord; fresh: boolean } | null {
  const { key, step, current, ladder, profiles, existing, excludeFamily } = input;
  if (ladder.length === 0) return null;
  if (existing) {
    const kept = existing.step === step ? pickProfile(profiles, existing.profile) : null;
    return kept ? { config: materializeProfile(kept), record: existing, fresh: false } : null;
  }
  const trial = routeTrialFor(key);
  if (!trial || trial.step !== step) return null;
  const next = neighbourFor(ladder, profiles, current, trial.dir, step === "review" ? excludeFamily : undefined);
  if (!next) return null;
  return { config: materializeProfile(next), record: { step, dir: trial.dir, profile: next.id, from: current.provider }, fresh: true };
}

// One merged trial story's result. `from` is the step's default when the trial ran; `costRatio` is `variance.costUsd`.
export type TrialOutcome = { dir: RouteDir; profile: string; from: string; success: boolean; costRatio: number | null; extraRounds: number; highRisk: boolean };
export type ControlOutcome = Omit<TrialOutcome, "dir" | "profile" | "from">;
export type Promotion = { key: string; profile: string; why: string };

export const MIN_TRIALS = 10;

const number = (value: string | undefined) => Number.parseInt(value ?? "", 10) || 0;

// `variance.costUsd` (actual ÷ expected), or null when the story has none.
export function costRatio(raw: string | undefined): number | null {
  try {
    const cost = (JSON.parse(raw ?? "null") as { costUsd?: unknown } | null)?.costUsd;
    return typeof cost === "number" ? cost : null;
  } catch {
    return null;
  }
}

export function outcomeOf(story: StoryInput, meta: Record<string, string>): ControlOutcome {
  const fixes = number(meta.fix_attempts);
  const blocked = readOutcome(story.text).entries.some((entry) => entry.title.startsWith("Blocked"));
  return {
    success: fixes === 0 && !blocked,
    costRatio: costRatio(meta.variance),
    extraRounds: number(meta.review_rounds) + fixes,
    // A story whose second Review ran touched the repo's high-risk (`secondReview.paths`) files.
    highRisk: Boolean(meta.second_review || meta.second_review_sha || meta.second_review_profile),
  };
}
const MIN_DROP = 0.3;
const MIN_ROUNDS_DROP = 0.5;

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const costs = (rows: { costRatio: number | null }[]) => rows.flatMap((row) => (row.costRatio === null ? [] : [row.costRatio]));
const successRate = (rows: { success: boolean }[]) => rows.filter((row) => row.success).length / rows.length;

// The profile a step should move to, or null. Trials made against another default are stale and ignored. Cheaper:
// success no worse than the controls' and median cost ratio lower. Stronger: high-risk stories only, with mean extra
// rounds at least 30% and 0.5 lower, written to `profileHighRisk.<step>` so only high-risk work moves.
export function promotionFor(step: ProfileStep, trials: TrialOutcome[], controls: ControlOutcome[], from: string): Promotion | null {
  const fresh = trials.filter((t) => t.from === from);
  const groups = new Map<string, TrialOutcome[]>();
  for (const t of fresh) groups.set(`${t.dir}:${t.profile}`, [...(groups.get(`${t.dir}:${t.profile}`) ?? []), t]);
  for (const group of groups.values()) {
    if (group.length < MIN_TRIALS) continue;
    const { dir, profile } = group[0];
    if (dir === "cheaper") {
      const base = costs(controls);
      const mine = costs(group);
      if (!controls.length || !base.length || !mine.length) continue;
      if (successRate(group) >= successRate(controls) && median(mine) < median(base)) {
        return { key: `profile.${step}`, profile, why: `${group.length} trials: success ${Math.round(successRate(group) * 100)}% vs ${Math.round(successRate(controls) * 100)}%, median cost ratio ${median(mine).toFixed(2)} vs ${median(base).toFixed(2)} over ${controls.length} controls` };
      }
    } else if (step !== "plan") {
      const risky = group.filter((t) => t.highRisk);
      const baseRisky = controls.filter((c) => c.highRisk);
      if (risky.length < MIN_TRIALS || !baseRisky.length) continue;
      const mineRounds = mean(risky.map((t) => t.extraRounds));
      const baseRounds = mean(baseRisky.map((c) => c.extraRounds));
      if (baseRounds - mineRounds >= MIN_ROUNDS_DROP && mineRounds <= baseRounds * (1 - MIN_DROP)) {
        return { key: `profileHighRisk.${step}`, profile, why: `${risky.length} high-risk trials: mean extra rounds ${mineRounds.toFixed(2)} vs ${baseRounds.toFixed(2)} over ${baseRisky.length} controls` };
      }
    }
  }
  return null;
}
