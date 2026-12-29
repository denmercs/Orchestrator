import { execFileSync } from "node:child_process";
import { materializeProfile, modelFamily, modelOf, pickProfile, profilesFromConfigGet, type AgentProfile } from "../shared/agent-profiles";
import type { LoopConfig } from "../shared/initiative-loop";
import type { LoopHost } from "../shared/loop-host";
import type { RepoSecondReview } from "../shared/repo-pipeline";
import { globMatch } from "../shared/runtime-evidence";
import { MARKERS, readFindings, readMarker } from "../shared/story-method";
import { writeFrontmatter } from "./harness-layout";
import { recordDecision } from "./decision-log";
import { STAY, profilesOf, type Initiative, type Outcome, type StoryFile } from "./initiative-loop/common";
import type { LoopContext } from "./initiative-loop/context";
import { startStep } from "./initiative-loop/steps";
import { repoSecondReview } from "./repo-pipeline";

export type SecondReviewInput = {
  block: RepoSecondReview | null;
  changed: string[];
  head: string;
  // Story frontmatter: `second_review`, `second_review_sha`, `review_model` (the first Review's `provider/model`).
  meta: Record<string, string | undefined>;
  profile: AgentProfile | null;
};

export type SecondReviewDecision =
  | { kind: "recorded"; sha: string; profile: string }
  | { kind: "skip" }
  | { kind: "blocked"; text: string }
  | { kind: "skipped"; text: string }
  | { kind: "start"; profile: AgentProfile; warn: boolean; matched: string[] };

// What to do after a clear first Review. The first match wins.
export function secondReviewDecision(input: SecondReviewInput): SecondReviewDecision {
  const { block, changed, head, meta, profile } = input;
  if (meta.second_review) return { kind: "recorded", sha: head, profile: meta.second_review };
  if (!block) return { kind: "skip" };
  const matched = changed.filter((path) => block.paths.some((glob) => globMatch(glob, path)));
  if (matched.length === 0 || meta.second_review_sha === head) return { kind: "skip" };
  if (!profile) return { kind: "blocked", text: `secondReview.profile ${block.profile} isn't set up on this host` };
  const second = materializeProfile(profile);
  const first = meta.review_model ? { provider: meta.review_model } : null;
  const secondModel = modelOf(second);
  if (first && secondModel && modelOf(first) === secondModel) {
    return { kind: "skipped", text: `same model as Review (${secondModel})` };
  }
  return { kind: "start", profile, warn: first !== null && modelFamily(first) === modelFamily(second), matched };
}

// Files committed on the branch since it left `base`; uncommitted edits are not counted.
export function changedPaths(worktree: string, base: string): string[] {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  const mergeBase = git("merge-base", base, "HEAD");
  return git("diff", "--name-only", mergeBase, "HEAD").split("\n").filter(Boolean);
}

const headSha = (worktree: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();

// The committed paths that fall under the repo's secondReview globs (none when it has no block, or git can't say).
export function secondReviewPaths(worktree: string, base: string): string[] {
  const block = repoSecondReview(worktree);
  if (!block) return [];
  try {
    return changedPaths(worktree, base).filter((path) => block.paths.some((glob) => globMatch(glob, path)));
  } catch {
    return [];
  }
}

// The planned paths that fall under the repo's secondReview globs (none when it has no block).
export function plannedSecondReviewPaths(worktree: string, planned: string[]): string[] {
  const block = repoSecondReview(worktree);
  return block ? planned.filter((path) => block.paths.some((glob) => globMatch(glob, path))) : [];
}

// A recheck's Review ended (however it ended): a clear checklist signs off `sha`, the head it read, and clears the hold;
// open items keep the hold and record how many; no verdict leaves it held. Only open items under `## Review findings`
// count, as in afterReview, so earlier ticked items don't hold it.
export function finishSecondRecheck(story: StoryFile, sha: string, state: string, completed: boolean): void {
  const { meta } = story;
  const done = { second_review_recheck: null };
  // The findings card names the head the recheck read, which outlives the recheck.
  const { marker } = readMarker(state);
  if (!completed || (marker !== MARKERS.reviewDone && marker !== MARKERS.reviewFailed)) {
    writeFrontmatter(story.path, done);
    recordDecision(story, { kind: "second-review", text: `Second review for ${story.id} ended without a verdict on ${sha.slice(0, 7)}`, by: "second-review", why: "the recheck finished without a review marker" });
    return;
  }
  const findings = readFindings(state);
  const open = findings.filter((finding) => !finding.done).length;
  const failed = open > 0 || (marker === MARKERS.reviewFailed && findings.length === 0);
  if (failed) {
    writeFrontmatter(story.path, { ...done, second_review_findings: Math.max(open, 1), second_review_recheck_sha: sha });
    recordDecision(story, { kind: "second-review", text: `Second review found ${Math.max(open, 1)} issues in ${story.id} at ${sha.slice(0, 7)}`, by: "second-review", why: "the recheck left open findings" });
    return;
  }
  const block = repoSecondReview(meta.worktree as string);
  writeFrontmatter(story.path, {
    ...done,
    second_review_sha: sha,
    second_review_profile: meta.second_review_profile || block?.profile || null,
    second_review_stale: null,
    second_review_stale_sha: null,
    second_review_findings: null,
    second_review_recheck_sha: null,
  });
  recordDecision(story, { kind: "second-review", text: `Second review passed ${story.id} at ${sha.slice(0, 7)}`, by: "second-review", why: "the recheck found no open findings" });
}

// What the review handler does once a Review's checklist is clear: null lets the story go on to its PR, an
// outcome holds it (the second Review is running, or can't run). Findings never get here; the handler clears
// `second_review` for them so the fix round's first Review starts clean.
export async function afterClearReview(
  ctx: LoopContext,
  loopHost: LoopHost,
  config: LoopConfig,
  init: Initiative,
  phaseDir: string,
  story: StoryFile,
  at: { round: number; phase?: string; on: boolean },
): Promise<Outcome | null> {
  const { meta } = story;
  const worktree = meta.worktree as string;
  const block = repoSecondReview(worktree);
  // No secondReview block: nothing to do, and no git call (the worktree may not be a checkout).
  if (!block) return null;
  const head = headSha(worktree);
  // Only a repo with a block, and a story not already in its second Review, needs the diff; the profile only when a path matches.
  let changed: string[] = [];
  let profile: AgentProfile | null = null;
  if (block && !meta.second_review) {
    try {
      changed = changedPaths(worktree, meta.base || "origin/main");
    } catch (error) {
      const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
      return { kind: "block", reason: `secondReview: couldn't list the changed files (${why})`, cause: "second-review" };
    }
    if (changed.some((path) => block.paths.some((glob) => globMatch(glob, path)))) {
      profile = pickProfile(profilesFromConfigGet(await profilesOf(loopHost).config.get()), block.profile);
    }
  }
  const decision = secondReviewDecision({ block, changed, head, meta, profile });
  switch (decision.kind) {
    case "recorded":
      writeFrontmatter(story.path, { second_review_sha: decision.sha, second_review_profile: decision.profile, second_review: null });
      return null;
    case "skip":
      return null;
    case "blocked":
      return { kind: "block", reason: decision.text, cause: "second-review" };
    case "skipped":
      if (meta.second_review_skipped_sha !== head) {
        writeFrontmatter(story.path, { second_review_skipped: decision.text, second_review_skipped_sha: head });
        recordDecision(story, { kind: "second-review", text: `Second Review skipped for ${story.id}: ${decision.text}`, by: "policy", why: "the second Review check decided to skip" });
      }
      return null;
    case "start": {
      if (!at.on) return STAY;
      const started = await startStep(ctx, loopHost, config, init, phaseDir, story, "review", at.round, {
        phase: at.phase,
        second: { profile: block!.profile, paths: decision.matched },
      });
      if (started && decision.warn) recordDecision(story, { kind: "second-review", text: `Second Review for ${story.id} runs on the same model family as the first Review`, by: "policy", why: "the second Review profile shares a model family with the first Review" });
      return STAY;
    }
  }
}
