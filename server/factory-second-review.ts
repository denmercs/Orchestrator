import { join } from "node:path";
import { pickProfile, type AgentProfile } from "../shared/agent-profiles";
import { baseBranch } from "../shared/story-method";
import { globMatch } from "../shared/runtime-evidence";
import type { FactorySlice } from "../shared/factory";
import { block } from "./factory-block";
import { sliceDir, writeSliceState } from "./factory-layout";
import { missionProfiles, type launcher } from "./factory-seat-launch";
import { readText, worktreeHead } from "./factory-seat-state";
import type { TickPaseo, TickResult } from "./factory-tick";
import { shipSwitchOn } from "./factory-verify-gate";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { repoSecondReview } from "./repo-pipeline";
import { changedPaths, secondReviewDecision, secondReviewPaths } from "./second-review";
import { highRiskChanged, secondReviewStaleOf } from "./verify-gate";

// The factory's second Review on risky paths: a `ship` slice whose first Review came back clean and whose branch touches the
// repo's `secondReview.paths` runs Review once more on the repo's `secondReview.profile`, as the story loop does. The decision is
// the loop's own (`secondReviewDecision`); this only reads its inputs from the slice and acts on its answer.
//
// - `second_review: off` in a slice's state.md or mission.md skips it; the slice wins over the mission.
// - The outcome is on the slice's state.md as `second_review_result` (`ran`, `passed`, `blocked`, `not needed`, `off`) and
//   `second_review_result_sha`, the head it was decided on.

// What to do once a ship slice's first Review is clean: null lets the slice go on to ship, a result holds it (the second Review
// just started, or can't run).
export async function factorySecondReview(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  launch: ReturnType<typeof launcher>,
): Promise<TickResult | null> {
  const { state } = slice;
  if (state.kind !== "ship") return null;
  const head = await worktreeHead(state.worktree);
  if (!head) return null;
  const file = join(sliceDir(root, slice.mission, slice.id), "state.md");
  const record = (result: string) => writeFrontmatter(file, { second_review_result: result, second_review_result_sha: head });
  if (!shipSwitchOn(root, slice, "second_review")) {
    record("off");
    return null;
  }
  const meta = frontmatter(readText(state.story));
  const repoBlock = repoSecondReview(state.worktree);
  let changed: string[] = [];
  let profile: AgentProfile | null = null;
  if (repoBlock && !meta.second_review) {
    try {
      changed = changedPaths(state.worktree, meta.base || "origin/main");
    } catch (error) {
      const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
      return { kind: "waiting", slice: slice.id, why: `secondReview: couldn't list the changed files (${why})` };
    }
    if (changed.some((path) => repoBlock.paths.some((glob) => globMatch(glob, path)))) {
      profile = pickProfile(await missionProfiles(ports), repoBlock.profile);
    }
  }
  const decision = secondReviewDecision({ block: repoBlock, changed, head, meta, profile });
  switch (decision.kind) {
    case "recorded":
      writeFrontmatter(state.story, { second_review_sha: decision.sha, second_review_profile: decision.profile, second_review: null });
      record("passed");
      return null;
    case "skip":
      // A head the second Review already passed stays `passed`.
      if (meta.second_review_sha !== head) record("not needed");
      return null;
    case "blocked":
      return block(root, slice, ports, decision.text);
    case "skipped":
      if (meta.second_review_skipped_sha !== head) {
        writeFrontmatter(state.story, { second_review_skipped: decision.text, second_review_skipped_sha: head });
      }
      record("not needed");
      return null;
    case "start": {
      const round = Number(meta.round) || 1;
      const started = await launch("review", round, { second: { profile: repoBlock?.profile ?? "", paths: decision.matched } });
      if (started.kind !== "waiting") record("ran");
      return started;
    }
  }
}

// A ship slice whose second Review passed at one head, now on another: when the high-risk files changed since (a CI fix, a merge
// from main), the PR is not opened or reported ready on that head. The slice goes back to `review` and the second Review starts
// on the new head; null lets ship go on. A git error holds and waits, and the next tick compares again.
export async function secondReviewShipHold(
  root: string,
  slice: FactorySlice,
  makeLaunch: () => ReturnType<typeof launcher>,
): Promise<TickResult | null> {
  const { state } = slice;
  if (!shipSwitchOn(root, slice, "second_review")) return null;
  const repoBlock = repoSecondReview(state.worktree);
  const head = await worktreeHead(state.worktree);
  const meta = frontmatter(readText(state.story));
  if (!repoBlock || !head || !meta.second_review_sha || meta.second_review_sha === head) return null;
  let stale = false;
  if (state.pr) {
    secondReviewStaleOf({ id: meta.id || slice.id, path: state.story, meta, body: "" }, state.worktree, repoBlock, head);
    const compared = frontmatter(readText(state.story));
    if (compared.second_review_stale_sha !== head) {
      return { kind: "waiting", slice: slice.id, why: `secondReview: couldn't compare ${head.slice(0, 7)} with the second Review's head` };
    }
    stale = Boolean(compared.second_review_stale);
  } else {
    // No PR yet, so the branch isn't on origin: compare the local heads, without the loop's fetch.
    try {
      stale = highRiskChanged({ repo: state.worktree, base: baseBranch(meta.base), reviewedSha: meta.second_review_sha, headSha: head, paths: repoBlock.paths }).length > 0;
    } catch {
      return { kind: "waiting", slice: slice.id, why: `secondReview: couldn't compare ${head.slice(0, 7)} with the second Review's head` };
    }
  }
  if (!stale) return null;
  writeFrontmatter(state.story, { second_review_sha: null, second_review_stale: null });
  writeSliceState(root, slice.mission, slice.id, { phase: "review", seat: null, agent: null, head });
  const paths = secondReviewPaths(state.worktree, meta.base || "origin/main");
  return makeLaunch()("review", Number(meta.round) || 1, { second: { profile: repoBlock.profile, paths } });
}
