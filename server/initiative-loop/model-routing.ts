// Model routing in the loop: at merge, a step whose trials beat the repo's usual stories moves to the trialled profile.
import { parseFrontmatter } from "../plan-render";
import { readOutcome } from "../../shared/story-outcome";
import { PROFILE_STEPS } from "../../shared/initiative-loop";
import { promotionFor, type ControlOutcome, type TrialOutcome } from "../model-routing";
import { WINDOW, fileSource, type StoryInput } from "../repo-targets";
import { readTuning, setTuning } from "../tuning";
import type { Initiative, StoryFile } from "./common";

const number = (value: string | undefined) => Number.parseInt(value ?? "", 10) || 0;

// `variance.costUsd` (actual ÷ expected), or null when the story has none.
function costRatio(raw: string | undefined): number | null {
  try {
    const cost = (JSON.parse(raw ?? "null") as { costUsd?: unknown } | null)?.costUsd;
    return typeof cost === "number" ? cost : null;
  } catch {
    return null;
  }
}

// The trial a story recorded, or null: a malformed line counts as no trial.
function trialOf(raw: string | undefined): { step: string; dir: string; profile: string; from: string } | null {
  try {
    const trial = JSON.parse(raw ?? "null") as Record<string, unknown> | null;
    const ok = trial && [trial.step, trial.dir, trial.profile, trial.from].every((v) => typeof v === "string");
    return ok ? (trial as { step: string; dir: string; profile: string; from: string }) : null;
  } catch {
    return null;
  }
}

function outcomeOf(story: StoryInput, meta: Record<string, string>): ControlOutcome {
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

// After a merge: for each step, compares its trial stories with the last WINDOW merged non-trial, non-holdout stories
// and writes a promoted profile to the tuning file. Trials made against another default are ignored; the default is
// the `from` of the step's newest trial, since the loop keeps no other record of it. A failure only warns: it never
// undoes the merge.
export async function promoteRoutes(init: Initiative, story: StoryFile): Promise<void> {
  try {
    const merged = fileSource()
      .stories(init.root)
      .map((s) => ({ s, meta: parseFrontmatter(s.text).meta as Record<string, string> }))
      .sort((a, b) => a.s.mergedAt.localeCompare(b.s.mergedAt));
    const trials = merged.flatMap(({ s, meta }) => {
      const trial = trialOf(meta.route_trial);
      return trial ? [{ ...trial, ...outcomeOf(s, meta) }] : [];
    });
    if (trials.length === 0) return;
    const controls = merged
      .filter(({ meta }) => !trialOf(meta.route_trial) && meta.memory_arm !== "holdout")
      .slice(-WINDOW)
      .map(({ s, meta }) => outcomeOf(s, meta));
    const tuning = readTuning(init.root);
    for (const step of PROFILE_STEPS) {
      const mine = trials.filter((t) => t.step === step) as (TrialOutcome & { step: string })[];
      if (mine.length === 0) continue;
      const promotion = promotionFor(step, mine, controls, mine[mine.length - 1].from);
      if (!promotion || tuning.overrides[promotion.key] === promotion.profile) continue;
      setTuning(init.root, promotion.key, promotion.profile, promotion.why, new Date().toISOString());
    }
  } catch (error) {
    console.warn("orchestrator: model routing (promote) failed", story.id, error);
  }
}
