// Model routing in the loop: at merge, a step whose trials beat the repo's usual stories moves to the trialled profile,
// and a promotion whose first stories came out worse goes back.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "../plan-render";
import { readOutcome } from "../../shared/story-outcome";
import { PROFILE_STEPS } from "../../shared/initiative-loop";
import { materializeProfile, modelFamily, pickProfile, profilesFromConfigGet } from "../../shared/agent-profiles";
import type { LoopHost } from "../../shared/loop-host";
import { parseRouteRecord, promotionFor, type ControlOutcome, type TrialOutcome } from "../model-routing";
import { WINDOW, fileSource, type StoryInput } from "../repo-targets";
import { promotionBlocked, rollbacksFor } from "../promotion-rollback";
import { repoSecondReview } from "../repo-pipeline";
import { TUNING_FILE, readTuning, revertTuning, setTuning, tuningChangedAt, tuningHistory } from "../tuning";
import type { Initiative, StoryFile } from "./common";
import type { LoopContext } from "./context";
import { rowsOf } from "./story-targets";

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

// The raw tuning file, or null when there is none or it is not JSON (the reader already ignores such a file).
function readTuningFile(root: string): unknown {
  try {
    return existsSync(join(root, TUNING_FILE)) ? JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")) : null;
  } catch {
    return null;
  }
}

// After a merge: for each step, compares its trial stories with the last WINDOW merged non-trial, non-holdout stories
// and writes a promoted profile to the tuning file. The step's default is its `profile.<step>` override when set (else
// the `from` of its newest trial), and trials merged before the key's latest tuning change (the promoted key's own, for `profileHighRisk.<step>`) are ignored, so a manual
// change or a rollback isn't promoted back over. A `profile.review` in the second Review's model family is refused, and so is a profile that
// `rollbackPromotions` put back less than 24 window stories ago.
// A failure only warns: it never undoes the merge.
export async function promoteRoutes(init: Initiative, story: StoryFile, host: LoopHost): Promise<void> {
  try {
    const history = tuningHistory(readTuningFile(init.root));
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
      const mine = trials.filter((t) => t.step === step && (!changed || t.mergedAt > changed)) as (TrialOutcome & { step: string; mergedAt: string })[];
      if (mine.length === 0) continue;
      const override = tuning.overrides[key];
      const tuned = typeof override === "string" ? pickProfile(profiles, override) : null;
      if (typeof override === "string" && !tuned) continue;
      const from = tuned ? materializeProfile(tuned).provider : mine[mine.length - 1].from;
      let promotion = promotionFor(step, mine, controls, from);
      // A high-risk promotion also ignores trials merged before its own key's latest change (a rollback of it).
      const highChanged = promotion && promotion.key !== key ? tuningChangedAt(init.root, promotion.key) : null;
      if (promotion && highChanged) promotion = promotionFor(step, mine.filter((t) => t.mergedAt > highChanged), controls, from);
      if (!promotion || tuning.overrides[promotion.key] === promotion.profile) continue;
      if (promotion.key === key && step === "review") {
        const secondId = repoSecondReview(init.root)?.profile;
        const second = secondId ? pickProfile(profiles, secondId) : null;
        const next = pickProfile(profiles, promotion.profile);
        if (second && next && modelFamily(materializeProfile(next)) === modelFamily(materializeProfile(second))) continue;
      }
      if (promotionBlocked(history, merged.map(({ s }) => s), promotion.key, promotion.profile)) continue;
      setTuning(init.root, promotion.key, promotion.profile, promotion.why, new Date().toISOString());
    }
  } catch (error) {
    console.warn("orchestrator: model routing (promote) failed", story.id, error);
  }
}

// After a merge, before `promoteRoutes`: a current promotion whose first 12 window stories were worse than the 12 before it
// is put back to its recorded `from` (see `rollbacksFor`). One failed revert warns and leaves the others; the merge stands.
export async function rollbackPromotions(ctx: LoopContext, init: Initiative, story: StoryFile, host: LoopHost): Promise<void> {
  try {
    const history = tuningHistory(readTuningFile(init.root));
    if (history.length === 0) return;
    const rollbacks = rollbacksFor({
      history,
      stories: fileSource().stories(init.root),
      rows: await rowsOf(ctx),
      overrides: readTuning(init.root).overrides,
      profiles: profilesFromConfigGet(await host.readRunnerProfiles()),
    });
    for (const rollback of rollbacks) {
      try {
        revertTuning(init.root, rollback.key, rollback.to, rollback.why, new Date().toISOString());
      } catch (error) {
        console.warn("orchestrator: model routing (rollback) failed", story.id, rollback.key, error);
      }
    }
  } catch (error) {
    console.warn("orchestrator: model routing (rollback) failed", story.id, error);
  }
}
