// Model routing in the loop: at merge, a step whose trials beat the repo's usual stories moves to the trialled profile.
import { parseFrontmatter } from "../plan-render";
import { readOutcome } from "../../shared/story-outcome";
import { PROFILE_STEPS } from "../../shared/initiative-loop";
import { materializeProfile, modelFamily, pickProfile, profilesFromConfigGet } from "../../shared/agent-profiles";
import type { LoopHost } from "../../shared/loop-host";
import { parseRouteRecord, promotionFor, type ControlOutcome, type TrialOutcome } from "../model-routing";
import { WINDOW, fileSource, type StoryInput } from "../repo-targets";
import { repoSecondReview } from "../repo-pipeline";
import { readTuning, setTuning, tuningChangedAt } from "../tuning";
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
// and writes a promoted profile to the tuning file. The step's default is its `profile.<step>` override when set (else
// the `from` of its newest trial), and trials merged before the key's latest tuning change are ignored, so a manual
// change or a rollback isn't promoted back over. A `profile.review` in the second Review's model family is refused.
// A failure only warns: it never undoes the merge.
export async function promoteRoutes(init: Initiative, story: StoryFile, host: LoopHost): Promise<void> {
  try {
    const merged = fileSource()
      .stories(init.root)
      .map((s) => ({ s, meta: parseFrontmatter(s.text).meta as Record<string, string> }))
      .sort((a, b) => a.s.mergedAt.localeCompare(b.s.mergedAt));
    const trials = merged.flatMap(({ s, meta }) => {
      const record = parseRouteRecord(meta.route_trial);
      return record ? [{ ...record, ...outcomeOf(s, meta), mergedAt: s.mergedAt }] : [];
    });
    if (trials.length === 0) return;
    const controls = merged
      .filter(({ meta }) => !parseRouteRecord(meta.route_trial) && meta.memory_arm !== "holdout")
      .slice(-WINDOW)
      .map(({ s, meta }) => outcomeOf(s, meta));
    const tuning = readTuning(init.root);
    const profiles = profilesFromConfigGet(await host.readRunnerProfiles());
    for (const step of PROFILE_STEPS) {
      const key = `profile.${step}`;
      const changed = tuningChangedAt(init.root, key);
      const mine = trials.filter((t) => t.step === step && (!changed || t.mergedAt > changed)) as (TrialOutcome & { step: string })[];
      if (mine.length === 0) continue;
      const override = tuning.overrides[key];
      const tuned = typeof override === "string" ? pickProfile(profiles, override) : null;
      if (typeof override === "string" && !tuned) continue;
      const promotion = promotionFor(step, mine, controls, tuned ? materializeProfile(tuned).provider : mine[mine.length - 1].from);
      if (!promotion || tuning.overrides[promotion.key] === promotion.profile) continue;
      if (promotion.key === key && step === "review") {
        const secondId = repoSecondReview(init.root)?.profile;
        const second = secondId ? pickProfile(profiles, secondId) : null;
        const next = pickProfile(profiles, promotion.profile);
        if (second && next && modelFamily(materializeProfile(next)) === modelFamily(materializeProfile(second))) continue;
      }
      setTuning(init.root, promotion.key, promotion.profile, promotion.why, new Date().toISOString());
    }
  } catch (error) {
    console.warn("orchestrator: model routing (promote) failed", story.id, error);
  }
}
