import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeCoverageSnapshot } from "../coverage-snapshot";
import { causeOf } from "../block-cause";
import { ciAction, secondReviewHold, type CiState } from "../ci-watch";
import type { LoopConfig } from "../../shared/initiative-loop";
import type { LoopHost } from "../../shared/loop-host";
import { MARKERS, commitSubject, conflictBlock, conflictReason, readMarker, writeMarker } from "../../shared/story-method";
import { prPhaseId, fixPhase, treeOf } from "../story-tree";
import { initiativeLoopState, readStoryFiles, refreshInitiativeIndex, writeFrontmatter } from "../harness-layout";
import { failureReport, mergePr, prStatus, type PrStatus } from "../pr-checks";
import { secondReviewPaths } from "../second-review";
import { markAcceptanceDue } from "../phase-acceptance";
import { requestHarnessSync } from "../harness-autosync";
import { repoAutoMerge, repoMaxFixes, repoSecondReview, repoSubtractLine } from "../repo-pipeline";
import { gateSubtraction } from "../subtraction-gate";
import { mergeAllowed } from "../../shared/verify";
import { gateOf, ingestVerify, repoVerify, rerunVerify, requeueVerifyForScope, secondReviewStaleOf, startStoryVerify, verifyFixReport } from "../verify-gate";
import { syncVerifyStatus } from "../verify-status";
import { PushRefused, failureText, openStoryPr, pushStoryFix } from "../story-git";
import { guardHome, guardPush } from "../guardrail-calls";
import { recordDecision } from "../decision-log";
import { promoteRoutes, rollbackPromotions } from "./model-routing";
import { recordVariance, rowsOf } from "./story-targets";
import { recordNetLines } from "../net-lines";
import { autoTune } from "./tuner";
import { recordStory } from "../story-record";
import { removeDebrief } from "../debrief";
import { type StoryFile, type StoryRef, type Initiative, FACTORY_OWNS, isCheckout, readText, stateFile, recordOutcome, storyContext, block } from "./common";
import { adopted, locateStory } from "./registry";
import { startStep } from "./steps";
import { startConflictFixer } from "./conflict-fixer";
import { clearCauses, formatTally, parseTally } from "../../shared/recovery";
import { recover } from "../recovery";
import { mergeUpkeep } from "../memory-upkeep";
import { promoteCorrections, retirePromotion } from "../correction-promotion";
import type { LoopContext } from "./context";

// Review passed: the plugin commits leftovers, pushes and opens the PR. No agent is needed for this.
export async function openPr(ctx: LoopContext, init: Initiative, phaseDir: string, story: StoryFile, unfixed: string[] = []) {
  const { meta } = story;
  if (!meta.worktree) return;
  const worktree = meta.worktree;
  const storyCtx = storyContext(init, phaseDir, story);
  try {
    const subject = commitSubject(readText(stateFile(meta.worktree)), "Commit remaining changes");
    const pr = await openStoryPr(meta.worktree, { id: story.id, title: storyCtx.title, jira: false, branch: meta.branch ?? "", base: storyCtx.base, subject, unfixed }, () => guardPush(guardHome(ctx), story, worktree, storyCtx.base));
    // Nothing to ship: the work is already on the base, so the story is done and its dependents can go.
    if (!pr) {
      recordOutcome(story, { kind: "no-change" });
      writeFrontmatter(story.path, {
        status: "merged",
        merged_at: new Date().toISOString(),
        step: prPhaseId(treeOf(meta.worktree)),
        round: 1,
        cycle: null,
        agent: null,
        ci: null,
      });
      refreshInitiativeIndex(init.dir);
      return;
    }
    writeFileSync(stateFile(meta.worktree), writeMarker(readText(stateFile(meta.worktree)), `${MARKERS.prDone}\n${pr.url}`), "utf8");
    writeFrontmatter(story.path, { status: "pr-open", step: prPhaseId(treeOf(meta.worktree)), round: 1, cycle: null, agent: null, pr: pr.number, ci: "pending" });
    recordDecision(story, { kind: "merge", text: `Loop opened PR #${pr.number} for ${story.id}`, by: "policy", why: "the story's branch was pushed and a PR opened" });
    // The coverage snapshot is a record for Landed and the Story page; failing to write it never blocks the PR.
    // A repo with verify commands gets its snapshot from the Verify run instead, so this is only the fallback.
    if ((repoVerify(init.root) ?? repoVerify(meta.worktree))?.commands.length) return;
    try {
      await writeCoverageSnapshot({ initiativeDir: init.dir, storyId: story.id, checkout: meta.worktree, base: storyCtx.base });
    } catch (error) {
      console.warn(`Could not write the coverage snapshot for ${story.id}: ${failureText(error)}`);
    }
  } catch (error) {
    if (error instanceof PushRefused) return;
    block(story, `Could not open the PR: ${failureText(error)}`, "ci", "pr");
  }
}

// A Fix CI agent finished: commit and push its change so CI runs again.
export async function finishFix(ctx: LoopContext, story: StoryFile, init: Initiative) {
  const { meta } = story;
  if (!meta.worktree || meta.status !== "pr-open") return;
  const worktree = meta.worktree;
  const state = readText(stateFile(meta.worktree));
  if (readMarker(state).marker !== MARKERS.fixDone) return;
  try {
    const committed = await pushStoryFix(meta.worktree, commitSubject(state, "Fix failing CI checks"), () => guardPush(guardHome(ctx), story, worktree, storyContext(init, dirname(dirname(story.path)), story).base));
    // Nothing to push: the Fix may only have explained scope, which Verify has to look at again.
    if (!committed) requeueVerifyForScope(story, init, repoVerify(init.root) ?? repoVerify(meta.worktree));
  } catch (error) {
    if (error instanceof PushRefused) return;
    block(story, `Could not push the CI fix: ${failureText(error)}`, "ci", "ci");
  }
}

// A story's PR is merged: record the outcome and the merge commit, archive its workspace, refresh the index.
export async function recordMerged(ctx: LoopContext, loopHost: LoopHost, init: Initiative, story: StoryFile, pr: PrStatus) {
  const verifyAsked = Boolean(repoVerify(init.root) ?? repoVerify(isCheckout(story.meta.worktree) ? story.meta.worktree : init.root));
  const mergedAt = pr.mergedAt || new Date().toISOString();
  recordOutcome(story, { kind: "merged" });
  recordDecision(story, { kind: "merge", text: `${story.id} merged (PR #${pr.number})`, by: "policy", why: "the PR merged and the story is recorded as done" });
  writeFrontmatter(story.path, {
    status: "merged",
    merged_at: mergedAt,
    // Whether the head that merged is the head Verify passed on; only a repo that asks for Verify has an answer.
    ...(verifyAsked ? { merged_verified: story.meta.verified_sha && story.meta.verified_sha === pr.headSha ? "yes" : "no" } : {}),
    ...(pr.mergeCommit ? { merge_commit: pr.mergeCommit } : {}),
    ci: null,
    agent: null,
  });
  await recordVariance(ctx, init, story);
  // The net source lines come from the merge diff, so they are counted while the checkout still exists.
  recordNetLines(story, pr.mergeCommit);
  // A promotion whose numbers got worse goes back first, so the promotion pass below sees the reverted key.
  await rollbackPromotions(() => rowsOf(ctx), init, story, loopHost);
  // A step whose trial stories beat the usual ones moves to the trialled profile; a failure only warns.
  await promoteRoutes(init, story, loopHost);
  // Memory upkeep reads the worktree and its state.md, so it runs before the workspace is archived.
  await memoryUpkeep(ctx, init, story, pr);
  await autoTune(ctx, init, story, mergedAt);
  if (story.meta.workspace) await loopHost.archiveStoryWorkspace(story.meta.workspace);
  // A merged story's Debrief folder has no more use; a failure to delete it never undoes the merge.
  if (ctx.debriefHome) await removeDebrief({ path: story.path }, { home: ctx.debriefHome, readFactoryRoot: ctx.readFactoryRoot }).catch(() => undefined);
  // A phase over the SC-7 line gets a subtract story first; acceptance waits until the gate is clear.
  const phaseDir = dirname(dirname(story.path));
  if (gateSubtraction(init, phaseDir, repoSubtractLine(init.root)) === "clear") markAcceptanceDue(phaseDir, story);
  refreshInitiativeIndex(init.dir);
  // Back the .harness up in the background; it never holds up or fails the merge.
  requestHarnessSync(init.root, init.dir);
  // The story record is written in the background too, and a failed write never undoes the merge.
  recordStory(ctx.storyRecord, init, story, "merged");
  // A story that promoted a correction retires that note; it never throws, so a bad note is a warning, not a failed merge.
  try {
    retirePromotion(init.root, story.meta.discovered_from, pr.url);
  } catch (error) {
    console.warn("orchestrator: retiring the promoted correction failed", story.id, error);
  }
  // Corrections are captured in the background as well: a throw or a rejection is a warning, never a failed merge.
  captureCorrections(ctx, init, story, pr);
}

// Re-verifies memory against the merged story. Never throws: a failure is a warning, not a failed merge.
async function memoryUpkeep(ctx: LoopContext, init: Initiative, story: StoryFile, pr: PrStatus): Promise<void> {
  try {
    const refreshMemory = ctx.refreshMemory;
    const { warnings } = await mergeUpkeep({
      root: init.root,
      worktree: isCheckout(story.meta.worktree) ? story.meta.worktree : null,
      story: story.id,
      storyFile: story.path,
      base: story.meta.base || "origin/main",
      now: pr.mergedAt || new Date().toISOString(),
      mergeCommit: pr.mergeCommit,
      refresh: refreshMemory && ((worktree) => refreshMemory(init.root, worktree)),
      distill: ctx.distillMemory,
      log: (line) => console.warn("orchestrator: memory distill:", line),
    });
    for (const warning of warnings) console.warn("orchestrator:", warning, story.id);
  } catch (error) {
    console.warn("orchestrator: memory upkeep failed", story.id, error);
  }
}

// Capture runs in the background; once it has counted this story's corrections, any that now qualify get a promotion story.
function captureCorrections(ctx: LoopContext, init: Initiative, story: StoryFile, pr: PrStatus): void {
  if (!ctx.captureCorrections) return;
  const warn = (error: unknown) => console.warn("orchestrator: correction capture failed", story.id, error);
  const promote = () => {
    try {
      promoteCorrections({ init, phaseDir: dirname(dirname(story.path)) });
    } catch (error) {
      console.warn("orchestrator: correction promotion failed", story.id, error);
    }
  };
  try {
    const worktree = isCheckout(story.meta.worktree) ? story.meta.worktree : null;
    void Promise.resolve(ctx.captureCorrections({ root: init.root, story: { id: story.id, path: story.path }, worktree, prUrl: pr.url })).then(promote, warn);
  } catch (error) {
    warn(error);
  }
}

// An open story PR: record merges and CI, and start a Fix CI agent for a new failure.
export async function watchPr(ctx: LoopContext, loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, story: StoryFile) {
  const { meta } = story;
  const cwd = isCheckout(meta.worktree) ? meta.worktree : init.root;
  const pr = await prStatus(cwd, meta.pr || meta.branch || "");
  if (!pr) return;
  // The fix phase's retries win over the repo's `.orchestrator/pipeline.json` maxFixes, which wins over the host setting.
  const fix = fixPhase(treeOf(cwd)), maxFixes = fix?.retries ?? repoMaxFixes(cwd) ?? config.maxFixes;
  // autoMerge is read from the repo's own checkout too, so a story branched before it was turned on still gets it.
  const autoMerge = repoAutoMerge(init.root) || repoAutoMerge(cwd);
  const watch = { fixedSha: meta.fixed_sha ?? null, attempts: Number(meta.fix_attempts) || 0 };
  // Verify runs only when the repo has a verify block; a finished run is ingested first so this tick sees its result.
  const verifyConfig = repoVerify(init.root) ?? repoVerify(cwd);
  const freshStory = () => readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
  if (verifyConfig && pr.state !== "merged" && pr.state !== "closed") {
    if (meta.verify === "running") await ingestVerify(ctx.verify, init, story, verifyConfig, meta.verify_trigger ?? "new-head");
    else if (meta.verify === "queued" && meta.verify_sha === pr.headSha) await startStoryVerify(ctx.verify, init, story, verifyConfig, pr.headSha, meta.verify_trigger ?? "new-head");
    await syncVerifyStatus(init, freshStory(), verifyConfig, cwd, pr.headSha);
    if (freshStory().meta.status !== "pr-open") return;
  }
  const secondBlock = repoSecondReview(init.root) ?? repoSecondReview(cwd);
  if (pr.state !== "merged" && pr.state !== "closed") secondReviewStaleOf(freshStory(), cwd, secondBlock, pr.headSha);
  const gate = gateOf(freshStory().meta, verifyConfig, secondBlock, pr.headSha);
  const action = ciAction(pr, watch, maxFixes, autoMerge, gate);
  if (action.kind === "merged") {
    await recordMerged(ctx, loopHost, init, story, pr);
    return;
  }
  if (action.kind === "closed") {
    block(story, `PR #${pr.number} was closed without merging.`, "paused", "pr");
    return;
  }
  // A green head held only by the second Review: say so once per head and reason, not on every tick.
  const held = pr.state === "green" ? secondReviewHold(gate, pr) : null;
  if (held !== null) {
    const key = `${pr.headSha}|${held}`;
    if (freshStory().meta.merge_held !== key) {
      writeFrontmatter(story.path, { merge_held: key });
      recordDecision(story, { kind: "merge", text: `Loop is holding PR #${pr.number} for ${story.id}`, by: "policy", why: held });
    }
  }
  if (pr.conflicting) {
    // A running loop merges the base in with a conflict fixer; a stopped one only blocks, as the button then offers.
    if (initiativeLoopState(init.dir) === "on") await recover(ctx, story, causeOf({ pr }), { reason: conflictReason(pr.number), kind: "pr", loop: { init, phaseDir } });
    else block(story, conflictReason(pr.number), causeOf({ pr }), "pr");
    writeFrontmatter(story.path, { ci: null });
    return;
  }
  if (meta.ci !== action.ci) writeFrontmatter(story.path, { ci: action.ci });
  if (action.kind === "wait" || initiativeLoopState(init.dir) !== "on") return;
  if (action.kind === "verify") {
    if (verifyConfig) await startStoryVerify(ctx.verify, init, freshStory(), verifyConfig, action.headSha);
    return;
  }
  if (action.kind === "give-up") {
    block(story, action.reason, "ci", "ci");
    return;
  }
  if (action.kind === "merge") {
    // The next tick sees the merge and records it, as it does for a merge you make.
    try {
      await mergePr(cwd, pr.number, (gate.configured && gate.verifiedSha) || action.headSha);
      recordDecision(story, { kind: "merge", text: `Loop auto-merged PR #${pr.number}`, by: "policy", why: "the merge gate passed" });
    } catch (error) {
      // The PR may have merged meanwhile (a button, GitHub's own auto-merge): that is a merge, not a CI block.
      const again = await prStatus(cwd, pr.number);
      if (again?.state === "merged") {
        await recordMerged(ctx, loopHost, init, story, again);
        return;
      }
      const why = error instanceof Error ? error.message : String(error);
      block(story, `Auto-merge of PR #${pr.number} failed: ${why}`, "ci", "ci");
    }
    return;
  }
  if (action.kind === "skip") {
    // Fix CI is off: note this head once and keep waiting for the merge.
    writeFrontmatter(story.path, { fixed_sha: action.headSha, ci_fix: "skipped" });
    console.warn("orchestrator: Fix CI skipped", story.id, action.reason);
    return;
  }
  // The outcome entry counts the attempt (fix_attempts); the head is kept so it isn't fixed twice.
  // A Verify failure at this head leads the report, built from its run; GitHub's own failing checks follow.
  const verifyFailed = gate.configured && gate.status === "failed" && gate.verifySha === pr.headSha;
  const failing = verifyFailed ? verifyFixReport(init, story, pr.headSha, pr.failing.length > 0 ? await failureReport(cwd, pr.failing) : "") : null;
  recordOutcome(story, { kind: "fix", attempt: action.attempt, checks: [...(failing ? ["Verify"] : []), ...pr.failing.map((check) => check.name)] });
  writeFrontmatter(story.path, { fixed_sha: action.headSha });
  await startStep(ctx, loopHost, config, init, phaseDir, freshStory(), "fix", action.attempt, { failing: failing ?? (await failureReport(cwd, pr.failing)), phase: fix?.id });
}


// A story blocked on its PR (a conflict) goes back to pr-open once the PR merged elsewhere or no longer conflicts,
// so a branch someone updated or a PR someone merged by hand is picked up without a click. A closed PR stays blocked.
export async function recheckPrBlock(ctx: LoopContext, loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, story: StoryFile) {
  const { meta } = story;
  const cwd = isCheckout(meta.worktree) ? meta.worktree : init.root;
  const pr = await prStatus(cwd, meta.pr || "");
  if (!pr || pr.state === "closed") return;
  if (pr.state !== "merged" && pr.conflicting) {
    // Still conflicting. A failed fixer is how the next attempt starts: with none running, no alert out yet and
    // the loop on, recover counts it and starts another (or alerts at the cap). Never a second beside a live one.
    if (meta.alert || initiativeLoopState(init.dir) !== "on" || !conflictBlock(meta.blocked_reason ?? "")) return;
    if (meta.conflict_fixer) {
      const status = (await loopHost.refreshSession(meta.conflict_fixer))?.status;
      if (status === "running" || status === "initializing") return;
    }
    await recover(ctx, story, "pr-conflict", { reason: conflictReason(pr.number), kind: "pr", loop: { init, phaseDir } });
    return;
  }
  // The conflict is gone (or the PR merged): the story starts over on its PR, the conflict's attempts and alert forgotten.
  const tally = parseTally(meta.cause_tally);
  writeFrontmatter(story.path, {
    status: "pr-open", blocked_reason: null, blocked_from: null, blocked_at: null, block_kind: null, block_cause: null, conflict_fixer: null, alert: null,
    ...(tally["pr-conflict"] ? { cause_tally: formatTally(clearCauses(tally, ["pr-conflict"])) } : {}),
  });
  const fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id);
  if (fresh) await watchPr(ctx, loopHost, config, init, phaseDir, fresh);
}

// The PR share of the public object: what the board asks about a story's PR, and the two PR actions.
export function prMethods(ctx: LoopContext) {
  return {
    // The story's PR number while that PR is closed, so Retry doesn't reopen a PR block that would
    // block again; null when it's open, merged, unknown or there is none. gh runs outside the chain.
    async closedPr(input: StoryRef): Promise<number | null> {
      const found = await ctx.serial(async () => locateStory(input));
      const target = found ? found.story.meta.pr || found.story.meta.branch : "";
      if (!found || !target) return null;
      const pr = await prStatus(found.init.root, target);
      return pr?.state === "closed" ? pr.number : null;
    },

    // The open PR's number, url, head and CI state, for the merge confirm; null when the story has no
    // PR to read. Read off the chain, like closedPr.
    async mergeInfo(input: StoryRef): Promise<{ pr: number; url: string; headSha: string; ci: CiState; verify: string | null } | null> {
      const found = await ctx.serial(async () => locateStory(input));
      const target = found ? found.story.meta.pr || found.story.meta.branch : "";
      if (!found || !target) return null;
      const pr = await prStatus(found.init.root, target);
      if (!pr || pr.state === "closed") return null;
      const storyCwd = isCheckout(found.story.meta.worktree) ? found.story.meta.worktree : found.init.root;
      const gate = gateOf(found.story.meta, repoVerify(found.init.root) ?? repoVerify(storyCwd), repoSecondReview(found.init.root) ?? repoSecondReview(storyCwd), pr.headSha);
      const ci: CiState = pr.state === "no-checks" ? "none" : pr.state === "merged" ? "green" : pr.state;
      const base = { pr: pr.number, url: pr.url, headSha: pr.headSha, ci };
      // The merge confirm's Verify line: Verified <sha>, or why the head cannot merge; null for a repo with no verify block.
      const allowed = mergeAllowed(gate, pr.headSha);
      return { ...base, verify: !allowed.ok && (gate.configured || gate.secondReview) ? allowed.why : !gate.configured ? null : `Verified ${pr.headSha.slice(0, 7)}` };
    },

    // Run Verify again: clears the story's Verify record (and a Verify block) so the next watchPr tick starts a fresh run.
    // On the chain, so it can't race a tick; no Paseo needed.
    rerunVerify(input: StoryRef): Promise<{ error: string | null }> {
      return ctx.serial(async () => {
        const found = locateStory(input);
        if (!found) return { error: `${input.storyId} isn't on that board.` };
        const { init, story } = found;
        if (await adopted(ctx, init, story)) return { error: FACTORY_OWNS(story) };
        const cwd = isCheckout(story.meta.worktree) ? story.meta.worktree : init.root;
        return rerunVerify(story, repoVerify(init.root) ?? repoVerify(cwd));
      });
    },

    // Run the second Review on the PR head: pulls the head into the story worktree and starts a Review on the
    // secondReview profile, the story staying pr-open. On the chain; one that is still running refuses a second.
    recheckSecondReview(input: StoryRef): Promise<{ agentId: string | null; error: string | null }> {
      return ctx.serial(async () => {
        const fail = (error: string) => ({ agentId: null, error });
        const found = locateStory(input);
        if (!found) return fail(`${input.storyId} isn't on that board.`);
        const { init, story } = found;
        const { meta } = story;
        if (meta.status !== "pr-open" || !meta.worktree || !meta.branch) return fail(`${story.id} has no open PR to recheck.`);
        if (await adopted(ctx, init, story)) return fail(FACTORY_OWNS(story));
        if (!ctx.host) return fail("The loop isn't connected to Paseo.");
        const block = repoSecondReview(init.root) ?? repoSecondReview(meta.worktree);
        if (!block) return fail("This repo has no secondReview block.");
        if (meta.second_review_recheck) {
          const status = (await ctx.host.refreshSession(meta.second_review_recheck))?.status;
          if (status === "running" || status === "initializing") return fail("A second Review is already running");
        }
        let sha: string;
        try {
          execFileSync("git", ["pull", "--ff-only", "origin", meta.branch], { cwd: meta.worktree, encoding: "utf8", stdio: "pipe" });
          sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: meta.worktree, encoding: "utf8" }).trim();
        } catch (error) {
          return fail(`Couldn't pull ${meta.branch}: ${failureText(error)}`);
        }
        try {
          const agentId = await startStep(ctx, ctx.host, await ctx.readConfig(), init, dirname(dirname(story.path)), story, "review", Number(meta.round) || 1, {
            second: { profile: block.profile, paths: secondReviewPaths(meta.worktree, meta.base || "origin/main") },
            recheck: sha,
          });
          if (agentId) writeFrontmatter(story.path, { second_review_recheck_sha: sha, second_review_findings: null });
          return agentId ? { agentId, error: null } : fail("A second Review is already running");
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      });
    },

    // Merge the head you confirmed. Runs on the chain, so it can't race an auto-merge: whichever runs second
    // sees the PR merged and just records it. A moved head or a PR that isn't green is refused.
    mergeStory(input: StoryRef, headSha: string): Promise<{ ok: boolean; error: string | null }> {
      return ctx.serial(async () => {
        const found = locateStory(input);
        if (!found) return { ok: false, error: `${input.storyId} isn't on that board.` };
        const { init, story } = found;
        const { meta } = story;
        if (meta.status !== "pr-open" || !meta.pr) return { ok: false, error: `${story.id} has no open PR to merge.` };
        if (await adopted(ctx, init, story)) return { ok: false, error: FACTORY_OWNS(story) };
        if (!ctx.host) return { ok: false, error: "The loop isn't connected to Paseo." };
        const cwd = isCheckout(meta.worktree) ? meta.worktree : init.root;
        const pr = await prStatus(cwd, meta.pr);
        if (!pr) return { ok: false, error: `Couldn't read PR #${meta.pr}.` };
        if (pr.state === "merged") {
          await recordMerged(ctx, ctx.host, init, story, pr);
          return { ok: true, error: null };
        }
        if (pr.state === "closed") return { ok: false, error: `PR #${pr.number} was closed without merging.` };
        if (pr.headSha !== headSha) return { ok: false, error: `PR #${pr.number} has new commits; check CI again` };
        if (pr.state !== "green") return { ok: false, error: `PR #${pr.number} isn't green; check CI again` };
        // A repo with a verify block merges only a head Verify passed on.
        const allowed = mergeAllowed(gateOf(meta, repoVerify(init.root) ?? repoVerify(cwd), repoSecondReview(init.root) ?? repoSecondReview(cwd), headSha), headSha);
        if (!allowed.ok) return { ok: false, error: `PR #${pr.number}: ${allowed.why}` };
        try {
          await mergePr(cwd, pr.number, headSha);
        } catch (error) {
          // It may have merged meanwhile (GitHub's own auto-merge): that is a merge, not a failure.
          const again = await prStatus(cwd, pr.number);
          if (again?.state === "merged") {
            await recordMerged(ctx, ctx.host, init, story, again);
            return { ok: true, error: null };
          }
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        const merged = await prStatus(cwd, pr.number);
        if (merged?.state === "merged") await recordMerged(ctx, ctx.host, init, story, merged);
        return { ok: true, error: null };
      });
    },

    // Start one agent to merge the base into a conflict-blocked story's branch, resolve, test, commit and push.
    // Runs on the chain; a fixer that is still running refuses a second.
    fixConflicts(loopHost: LoopHost, input: StoryRef): Promise<{ agentId: string | null; error: string | null }> {
      return ctx.serial(async () => {
        const fail = (error: string) => ({ agentId: null, error });
        const found = locateStory(input);
        if (!found) return fail(`${input.storyId} isn't on that board.`);
        const { init, story } = found;
        const { meta } = story;
        if (meta.status !== "blocked" || meta.block_kind !== "pr" || !conflictBlock(meta.blocked_reason ?? "")) {
          return fail(`${story.id} isn't blocked on a PR conflict.`);
        }
        if (await adopted(ctx, init, story)) return fail(FACTORY_OWNS(story));
        return startConflictFixer(ctx, loopHost, init, story);
      });
    },
  };
}
