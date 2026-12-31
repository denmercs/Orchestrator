import { join } from "node:path";
import { sliceStory } from "../factory-slice-story";
import { writeSliceState } from "../factory-layout";
import { APPROVE_MESSAGE } from "../gate-actions";
import type { LoopConfig } from "../../shared/initiative-loop";
import type { LoopHost, LoopPermissionRequested, LoopPermissionResolved, LoopTurnEnded } from "../../shared/loop-host";
import { budgetMoney } from "../../shared/stats-strip";
import { storyCost } from "../context-telemetry";
import { loopRepoRoot } from "../factory-manager";
import { repoReviewMode } from "../repo-pipeline";
import { tunedReviewRounds } from "../tuning";
import { afterClearReview, finishSecondRecheck, secondReviewPaths } from "../second-review";
import { exploredPaths, toolSteps, type ToolItem } from "../../shared/exploration";
import { readMemory } from "../memory";
import { recordRereads, rereadNotes } from "../memory-use";
import { PHASES_DIR, initiativeLoopState, readStoryFiles, storyPhase, writeFrontmatter } from "../harness-layout";
import { prForBranch } from "../pr-checks";
import { MARKERS, STEP_LABELS, afterImplement, afterReview, reviewLimit, commitSubject, finishedCycles, implementStart, readCycles, readFindings, readMarker, readSection, stepPrompt, type Cycle, type LoopStep } from "../../shared/story-method";
import { finishAdvice } from "../advisor";
import { finishAcceptance } from "../phase-acceptance";
import { carryStuck, turnItems } from "../stuck-carry";
import { clearStuckTally, recover } from "../recovery";
import { causeOf } from "../block-cause";
import { endStep } from "../step-telemetry";
import { planMissing } from "../story-steps";
import { prepareFeatureMap, featureMapFailure } from "../feature-map";
import { prepareStepRuntime, runtimeFailure } from "../runtime-evidence";
import { retryBadOutput, stepOutputProblems } from "../step-output";
import { engineeringPrinciples } from "../kit-rules";
import { prepareTestingSkill } from "../testing-skill";
import { commitStory } from "../story-git";
import { limitNotice, limitNoticeProvider, usageLimitResumeAt } from "../usage-limit";
import { maybeRoundNudge } from "../round-nudge";
import { behaviourStep, edge, labelStep, phaseOf, stepOf, treeOf } from "../story-tree";
import type { PhaseKind, TreePhase } from "../../shared/loop-tree";
import { ROUND_NUDGE_AT, roundNudgeDetail, roundNudgeLine, roundNudgeDue } from "../../shared/round-nudge";
import { recordDecision, reviewDecision } from "../decision-log";
import { KIND, ACTIVE, SUPERVISED, SUPERVISED_STEPS, STEP_ANSWERS, STEP_DONE, PASS, STAY, PERMISSION, RESUME_LINE, type StoryFile, type Initiative, type Outcome, readText, autoApprovesPlans, storyContext, stateFile, recordOutcome, storyCap, block, gaveUp } from "./common";
import { initiativeAt, labelledStory, adopted } from "./registry";
import { resumeSkills, startStep, advance } from "./steps";
import { openPr, finishFix } from "./pr";
import { recordExpected } from "./story-targets";
import { planShape } from "../../shared/story-shape";
import { enterVerify, runVerifyNode } from "./verify-node";
import type { LoopContext } from "./context";

const TRACKED_STEPS = new Set(["plan", "implement", "review", "fix"]);

// Use tracking: at a completed turn end of the story's current step agent, flags each note this step's brief loaded whose
// files the step read before its first edit anyway (see memory-use.ts). Never throws: a failure is a `skill_warnings` entry.
function trackRereads(init: Initiative, story: StoryFile, labels: Record<string, string>, event: LoopTurnEnded) {
  const step = labelStep(labels);
  const { agent, worktree, step_started_at: startedAt, memory_step_loaded: loadedList } = story.meta;
  if (event.outcome.kind !== "completed" || !TRACKED_STEPS.has(step) || agent !== event.agentId || !worktree || !startedAt || !loadedList) return;
  try {
    const loaded = loadedList.split(",").map((id) => id.trim()).filter(Boolean);
    const read = exploredPaths(toolSteps((event.timeline ?? []) as readonly ToolItem[]), { step });
    const memory = readMemory(init.root);
    const ids = rereadNotes([...memory.areas, ...memory.notes], loaded, read, worktree);
    // Fix keeps its Review's `step_started_at`; each fix follows a new Review, so the (story, step, started) dedupe still holds.
    recordRereads({ root: init.root, story: story.id, step, startedAt, ids });
  } catch (error) {
    const warning = `memory use tracking failed: ${error instanceof Error ? error.message : String(error)}`;
    writeFrontmatter(story.path, { skill_warnings: [story.meta.skill_warnings, warning].filter(Boolean).join(" · ") });
  }
}

// The round 3 nudge for a story whose review round is `round`: the line carries its spend against the cap when
// `readCost` knows it, and `round_nudged` is written only when `onRoundNudge` says the line was delivered.
export async function roundNudge(ctx: LoopContext, init: Initiative, story: StoryFile, round: number, agentId: string) {
  const { onRoundNudge, readCost } = ctx;
  if (!onRoundNudge || !roundNudgeDue(story.meta, round)) return;
  const spend = readCost
    ? {
        spent: storyCost(await readCost.rows(), { initiative: init.slug, story: story.id, phase: storyPhase(story.path) }),
        cap: storyCap(story.meta, await readCost.cap()),
      }
    : undefined;
  await maybeRoundNudge(story.path, round, roundNudgeLine(story.id, story.meta.title, spend), (line) => onRoundNudge(agentId, line, roundNudgeDetail(spend)));
}

// Moves an in-flight story to its next step from the marker its current step wrote. True when the step's output was
// malformed and its agent was sent back to fix it (or the story was blocked); false when the nudge could not be sent.
export async function reconcile(ctx: LoopContext, loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, given: StoryFile, turnEnded: boolean): Promise<boolean | undefined> {
  const story = resumeLateAnswer(ctx, phaseDir, given);
  const { meta } = story;
  if (!meta.worktree || !ACTIVE.has(meta.status ?? "") || meta.status === "pr-open") return;
  const ended = { ...meta };
  const state = readText(stateFile(meta.worktree));
  if (!state) return;
  const tree = treeOf(meta.worktree), phase = phaseOf(tree, meta.step ?? "");
  const step = stepOf(meta.worktree, meta.step) as LoopStep;
  // A round 3 nudge nobody received is still pending: each tick tries again while the review round stays at 3 or more.
  if (["implement", "review"].includes(step) && meta.agent && Number(meta.round) >= ROUND_NUDGE_AT) {
    await roundNudge(ctx, init, story, Number(meta.round), meta.agent);
  }
  // The tick can see a marker an agent wrote mid-turn. Wait for its turn to end before committing
  // its work and moving on; the turn-end event does that.
  if (!turnEnded && meta.agent) {
    const status = (await loopHost.refreshSession(meta.agent))?.status;
    if (status === "running" || status === "initializing") return;
  }
  const problems = stepOutputProblems(meta.worktree, step, state, meta);
  if (problems.length) {
    return retryBadOutput(ctx, story, step, state, problems, { init, phaseDir });
  }
  const { marker, detail } = readMarker(state);
  const [round, on] = [Number(meta.round) || 1, initiativeLoopState(init.dir) === "on"];
  const go = (to: TreePhase, nextRound: number, more: { cycle?: Cycle; cycles?: Cycle[] } = {}) =>
    on ? startStep(ctx, loopHost, config, init, phaseDir, story, behaviourStep(to.kind) as LoopStep, nextRound, { ...more, phase: to.id }) : null;
  // Round 1 with cycles left: one subagents parent, or (`subagentCycles` off) the next cycle's own agent.
  const nextImplement = (to: TreePhase, from: number) => {
    const start = implementStart(state, from, config.subagentCycles && on);
    return "cycles" in start ? go(to, 1, { cycles: start.cycles }) : go(to, from, { cycle: start.cycle });
  };
  // Pause after this step was asked: stop at its boundary; Resume puts the status back and the next reconcile moves on.
  if (meta.pause_after_step === "true" && step !== "pr" && marker && STEP_DONE[step]?.includes(marker)) {
    block(story, `Paused after ${STEP_LABELS[step]}, as you asked.`, "paused", "manager-pause", false);
    writeFrontmatter(story.path, { pause_after_step: null });
    return;
  }
  // One handler per phase kind acts on the marker and says how the phase ended; the tree's edges say where next. fix-ci (the CI watcher's) and custom have none.
  const blocked = (reason: string): Outcome => ({ kind: "block", reason, cause: "bad-output" });
  const handlers: Partial<Record<PhaseKind, () => Promise<Outcome>>> = {
    plan: async () => {
      if (marker === MARKERS.planDone) {
        await recordExpected(ctx, init, story, state);
        // Plan's shape line becomes the story's shape, unless a human or an earlier plan already set one.
        const chosen = planShape(readSection(state, "Plan"));
        if (chosen && !meta.shape) writeFrontmatter(story.path, { shape: chosen.shape, shape_why: chosen.why || null });
        return PASS;
      }
      // `approve: auto` approves a plan once per story, with the Approve button's message; a second ask waits for you.
      // A planner that wrote no `## Plan` didn't plan (its session died, or a usage limit stopped it): nothing to approve.
      const planned = readSection(state, "Plan").trim().length > 0;
      const asked = planned && ((turnEnded && meta.status === "planning") || meta.status === "awaiting-approval");
      if (on && meta.agent && !meta.auto_approved && autoApprovesPlans(init) && asked) {
        await loopHost.sendToStep(meta.agent, APPROVE_MESSAGE);
        writeFrontmatter(story.path, { status: "planning", auto_approved: "plan" });
        recordDecision(story, { kind: "plan", text: `Loop approved the plan for ${story.id}`, by: "policy", why: "the initiative sets approve: auto, so the loop approved the plan once" });
      } else if (turnEnded && meta.status === "planning") writeFrontmatter(story.path, { status: "awaiting-approval" });
      return STAY;
    },
    // No gate: Diagnose hands its plan straight to Implement. A turn end without a marker is a stall.
    diagnose: async () =>
      marker === MARKERS.diagnoseDone ? PASS : marker === MARKERS.diagnoseBlocked ? blocked(detail || "Diagnose is blocked; open its session.") : STAY,
    implement: async () => {
      if (marker === MARKERS.implementBlocked) return blocked(detail || "Implement is blocked; open its session.");
      if (marker !== MARKERS.implementDone) return STAY;
      // A parent that ran the cycles in subagents must have ticked them all.
      const finished = finishedCycles(meta);
      const after = afterImplement(state, finished);
      if (after.kind === "blocked") return blocked(after.reason);
      const cycle = typeof finished === "number" ? readCycles(state).find((item) => item.number === finished) : undefined;
      await commitStory(meta.worktree as string, commitSubject(state, cycle?.name ?? (round > 1 ? "Fix review findings" : story.meta.title || story.id)));
      return after.kind === "cycle" ? { kind: "again" } : PASS;
    },
    review: async () => {
      if (marker !== MARKERS.reviewDone && marker !== MARKERS.reviewFailed) return STAY;
      // The checklist under ## Review findings decides (afterReview); the phase's `retries` replaces the repo's rounds.
      const after = afterReview(state, marker, round, reviewLimit(phase?.retries ?? tunedReviewRounds(loopRepoRoot(meta.worktree, init.root), config.reviewRounds, meta.memory_arm), meta.extra_rounds));
      // One line per verdict; a round-limit block is the block line. The top open finding is why a fix round starts.
      if (after.kind === "pr" || after.kind === "fix") {
        recordDecision(story, reviewDecision(story.id, after, meta, readFindings(state).find((finding) => !finding.done)?.text));
      }
      if (after.kind !== "pr" && meta.second_review) writeFrontmatter(story.path, { second_review: null });
      if (after.kind !== "pr") recordOutcome(story, { kind: "review-failed", round, findings: readSection(state, "Review findings").split("\n") });
      if (after.kind === "blocked") return blocked(after.reason);
      // A second Review that finds problems twice is an exception: the person is alerted instead of another fix round.
      if (after.kind === "fix" && meta.second_review) {
        const blocks = (Math.floor(Number(meta.second_review_blocks)) || 0) + 1;
        writeFrontmatter(story.path, { second_review_blocks: blocks });
        if (blocks >= 2) {
          block(story, "The second Review still has findings after a fix round; read them in the worktree.", "second-review", "step", false, undefined, "second-review");
          return STAY;
        }
      }
      if (after.kind === "pr") return (await afterClearReview(ctx, loopHost, config, init, phaseDir, story, { round, phase: phase?.id, on })) ?? { kind: "pass", unfixed: after.unfixed };
      // This round's fixes come from Review, not from an earlier failed Verify.
      if (meta.verify === "failed") writeFrontmatter(story.path, { verify: null });
      if (on && meta.agent && round + 1 === ROUND_NUDGE_AT) await roundNudge(ctx, init, story, round + 1, meta.agent);
      return { kind: "fail", round: round + 1 };
    },
    "open-pr": async () => {
      if (marker !== MARKERS.prDone) return STAY;
      const pr = await prForBranch(meta.worktree as string, meta.branch ?? "");
      if (pr) writeFrontmatter(story.path, { status: "pr-open", pr: pr.number, ci: "pending" });
      else if (turnEnded) return { kind: "block", reason: `Open PR finished but there is no open PR for ${meta.branch}.`, cause: "bad-output", at: "pr" };
      return STAY;
    },
    // No agent: the node starts, reads and passes or fails the repo's verify commands (verify-node.ts).
    // With the loop off its result would not be acted on, and a later call would restart the node for nothing.
    verify: async () => (on ? runVerifyNode(ctx, init, phaseDir, story, phase as TreePhase) : STAY),
  };
  // Acts on how phase `fromId` ended. Entering Verify runs it once and feeds its outcome back through here.
  const follow = async (outcome: Outcome, fromId: string): Promise<void> => {
    if (outcome.kind === "block") block(story, outcome.reason, outcome.cause, outcome.at ?? "step");
    else if (outcome.kind === "again" && phase) await nextImplement(phase, round);
    else if (outcome.kind === "pass" || outcome.kind === "fail") {
      const id = edge(tree, fromId, outcome.kind);
      const to = id ? phaseOf(tree, id) : null;
      if (!to) block(story, `Phase ${phaseOf(tree, fromId)?.label} ended the run without opening a PR`, "guardrail", "step");
      else if (to.kind === "verify") {
        if (!on) return;
        const next = await enterVerify(ctx, init, phaseDir, story, to);
        // Review's non-blocking findings ride along to the PR body when the node passes in the same call.
        await follow(next.kind === "pass" && outcome.kind === "pass" ? { ...next, unfixed: outcome.unfixed } : next, to.id);
      }
      else if (to.kind === "open-pr") {
        // Review's open non-blocking findings go to the PR body. After a Verify wait they are read again from the checklist:
        // Review passed, so any line still open is a non-blocking one it let through at its limit.
        const open = () => readFindings(state).filter((item) => !item.done).map((item) => item.text);
        const unfixed = outcome.kind !== "pass" ? undefined : (outcome.unfixed ?? (phaseOf(tree, fromId)?.kind === "verify" ? open() : undefined));
        if (on) await openPr(ctx, init, phaseDir, story, unfixed);
      }
      else if (to.kind === "custom") block(story, `Phase ${to.label} is a custom phase; custom phases run from S4`, "guardrail", "step");
      else if (to.kind === "fix-ci") block(story, `Phase ${to.label} runs from the PR's CI, not from a step.`, "guardrail", "step");
      else if (outcome.kind === "pass" && to.kind === "implement") await nextImplement(to, round);
      else await go(to, outcome.kind === "fail" ? outcome.round : round);
    }
  };
  await follow((await handlers[phase?.kind as PhaseKind]?.()) ?? STAY, meta.step ?? "");
  // A step that finished and got the story moving has moved it past any Blocked note an earlier try left in
  // ## Outcome. A step whose own transition blocked the story again has not.
  if (marker && STEP_DONE[step]?.includes(marker)) {
    const current = readStoryFiles(phaseDir).find((item) => item.id === story.id);
    // The pr step moves the story only once it found the PR; until then its Blocked note still stands.
    const moved = step === "pr" ? current?.meta.status === "pr-open" : current?.meta.status !== "blocked";
    if (current && moved) {
      recordOutcome(current, { kind: "resolved", step: STEP_LABELS[step] });
      // `ended` holds the step's own start: launchStep has already written the next step's step_started_at.
      await endStep({ path: story.path, id: story.id, meta: ended }, "done");
    }
  }
}

// The loop gave up on a step whose session was still working: once that step writes its answer,
// put the story back where it was so reconcile acts on it.
export function resumeLateAnswer(_ctx: LoopContext, phaseDir: string, story: StoryFile) {
  const { meta } = story;
  if (meta.status !== "blocked" || !gaveUp(meta) || !meta.worktree) return story;
  const marker = readMarker(readText(stateFile(meta.worktree))).marker ?? "";
  if (!STEP_ANSWERS[stepOf(meta.worktree, meta.step)]?.includes(marker)) return story;
  writeFrontmatter(story.path, {
    status: meta.blocked_from ?? null,
    blocked_reason: null,
    blocked_from: null,
    blocked_at: null,
    cause_tally: null,
    backoff_until: null,
    stalled: null,
    stalled_cause: null,
    paused_until: null,
    paused_for: null,
    block_kind: null,
    block_cause: null,
  });
  return readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
}

// The public turn-end methods the entry spreads into its returned object.
export function turnEndMethods(ctx: LoopContext) {
  return {
    // A fresh compact's prompt for a loop agent: its step prompt rebuilt from the story files, plus
    // the resume line. A cycle agent gets its cycle and the plan back, as startStep gave them.
    // A Fix CI resume has no failure report; the prompt points at the PR's checks.
    async resumePrompt(labels: Record<string, string>): Promise<string | null> {
      const loopStory = labelledStory(labels);
      const found = loopStory
        ? { story: loopStory.story, ctx: storyContext(loopStory.init, loopStory.phaseDir, loopStory.story) }
        : await sliceStory(ctx.readFactoryRoot, labels);
      const step = labelStep(labels) as LoopStep;
      if (!found || !step || !(step in STEP_LABELS)) return null;
      const { ctx: storyCtx } = found;
      const state = found.story.meta.worktree ? readText(stateFile(found.story.meta.worktree)) : "";
      const cycle = labels["loop-cycle"]
        ? readCycles(state).find((item) => String(item.number) === labels["loop-cycle"])
        : undefined;
      // A parent gets back only the cycles it hasn't ticked yet.
      const cycles =
        labels["loop-cycles"] === "subagents" ? readCycles(state).filter((item) => !item.done) : undefined;
      const round = Number(labels["loop-round"]) || 1;
      const light = step === "review" && repoReviewMode(found.story.meta.worktree || null) === "light";
      const worktree = found.story.meta.worktree;
      const runtime = worktree
        ? await prepareStepRuntime(worktree, step, { base: storyCtx.base, state, cycle }).catch((error) => runtimeFailure(step, error))
        : {};
      const featureMap = worktree
        ? await prepareFeatureMap(worktree, step, { base: storyCtx.base, state }).catch((error) => featureMapFailure(step, error))
        : {};
      const prompt = stepPrompt(step, storyCtx, {
        round,
        cycle,
        cycles,
        ...runtime,
        ...featureMap,
        plan: readSection(state, "Plan"),
        missing: found.story.meta.worktree ? planMissing(step, state, found.story.meta.worktree) : [],
        skills: await resumeSkills(ctx, step, found.story.meta, round),
        testingSkill: found.story.meta.worktree
          ? (await prepareTestingSkill(found.story.meta.worktree, step).catch(() => ({ path: undefined }))).path
          : undefined,
        principles: engineeringPrinciples(),
        ...(light ? { light: true } : {}),
        ...(labels["loop-second"] && worktree ? { second: { paths: secondReviewPaths(worktree, found.story.meta.base || "origin/main") } } : {}),
        ...(step === "implement" && round > 1 && found.story.meta.verify === "failed" ? { verifyFailed: true } : {}),
      });
      return `${prompt}\n\n${RESUME_LINE}`;
    },

    // After a fresh compact, the story's `agent:` follows the new session. Only when it still
    // names the old one, so a step that already moved on is left alone.
    handOver(labels: Record<string, string>, fromId: string, toId: string): Promise<void> {
      return ctx.serial(async () => {
        const found = labelledStory(labels);
        if (found) {
          if (found.story.meta.agent === fromId) writeFrontmatter(found.story.path, { agent: toId });
          return;
        }
        // A slice agent: its state.md and its story each follow the new session.
        const slice = await sliceStory(ctx.readFactoryRoot, labels);
        if (!slice) return;
        if (slice.story.meta.agent === fromId) writeFrontmatter(slice.story.path, { agent: toId });
        if (slice.slice.state.agent === fromId) writeSliceState(slice.root, slice.mission, slice.slice.id, { agent: toId });
      });
    },

    // Whether this session still owns its step: the story's `agent:` is it and the step's marker is
    // `<step>-running`. A step that wrote `-done` or moved on is not, so the context watch leaves it alone.
    stepActive(labels: Record<string, string>, agentId: string): Promise<boolean> {
      return ctx.serial(async () => {
        const found = labelledStory(labels) ?? (await sliceStory(ctx.readFactoryRoot, labels));
        const step = labels["loop-step"];
        const worktree = found?.story.meta.worktree;
        if (!found || !step || !worktree || found.story.meta.agent !== agentId) return false;
        return readMarker(readText(stateFile(worktree))).marker === `${labelStep(labels)}-running`;
      });
    },

    onTurnEnded(loopHost: LoopHost, event: LoopTurnEnded) {
      ctx.host = loopHost;
      const outcome = event.outcome;
      return ctx.serial(async () => {
        const refreshed = (await loopHost.refreshSession(event.agentId)) ?? null;
        const labels = refreshed?.labels ?? {};
        // A conflict fixer's turn ended, however it ended: the card stops saying "Fixing conflicts" and offers
        // Fix conflicts again. The story stays blocked; recheckPrBlock reopens it if the push cleared the conflict.
        if (labels.kind === "conflict-fixer" && labels["loop-repo"] && labels["loop-initiative"]) {
          const fixerInit = initiativeAt(labels["loop-repo"], labels["loop-initiative"]);
          const phaseDir = join(fixerInit.dir, PHASES_DIR, labels["loop-phase"] ?? "");
          const fixed = readStoryFiles(phaseDir).find((item) => item.id === labels["loop-story"]);
          if (fixed?.meta.conflict_fixer === event.agentId) writeFrontmatter(fixed.path, { conflict_fixer: null });
          return;
        }
        // A stopped recheck still ends: the card goes back to offering Run second Review.
        if (outcome.kind === "canceled" && labels["loop-recheck"] && labels["loop-repo"] && labels["loop-initiative"]) {
          const stopInit = initiativeAt(labels["loop-repo"], labels["loop-initiative"]);
          const stopped = readStoryFiles(join(stopInit.dir, PHASES_DIR, labels["loop-phase"] ?? "")).find((item) => item.id === labels["loop-story"]);
          if (stopped?.meta.second_review_recheck === event.agentId) writeFrontmatter(stopped.path, { second_review_recheck: null });
          return;
        }
        // The phase acceptance agent answers: its verdict goes to phase.md, not to a story.
        if (labels["loop-step"] === "acceptance" && labels["loop-repo"] && labels["loop-initiative"] && labels["loop-phase"]) {
          const accInit = initiativeAt(labels["loop-repo"], labels["loop-initiative"]);
          await finishAcceptance(accInit, join(accInit.dir, PHASES_DIR, labels["loop-phase"]), event, (await ctx.readConfig()).maxRetries);
          return;
        }
        // The advisor of a stuck story answers (or is stopped) before the step checks below, which it would never match.
        if (labels["loop-step"] === "advisor") {
          const found = labelledStory(labels);
          if (found) await finishAdvice(ctx, loopHost, found.init, found.phaseDir, found.story, event);
          return;
        }
        // You stopped it: the loop leaves it to you.
        if (outcome.kind === "canceled") {
          // It counts as the step's end only for the story's current agent and step, while the marker is still `-running`.
          const stopped = labelledStory(labels)?.story;
          const stoppedStep = labels["loop-step"];
          if (stopped?.meta.worktree && stoppedStep && stopped.meta.agent === event.agentId && stoppedStep === stopped.meta.step
            && readMarker(readText(stateFile(stopped.meta.worktree))).marker === `${stoppedStep}-running`) {
            await endStep(stopped, "canceled", ["You stopped it."]);
          }
          return;
        }
        // A factory slice's seat is the factory's: index.server.ts hands its turn to factorySeatTurnEnded first.
        if (labels.kind === "factory-seat") return;
        if (labels.kind !== KIND || !labels["loop-repo"] || !labels["loop-initiative"]) return;
        const init = initiativeAt(labels["loop-repo"], labels["loop-initiative"]);
        const phaseDir = join(init.dir, PHASES_DIR, labels["loop-phase"] ?? "");
        const story = readStoryFiles(phaseDir).find((item) => item.id === labels["loop-story"]);
        if (!story) return;
        if (await adopted(ctx, init, story)) return;
        // A recheck of the PR head by the second Review: it never moves the story, only the second-review record.
        if (labels["loop-recheck"]) {
          if (story.meta.second_review_recheck === event.agentId && story.meta.worktree) {
            finishSecondRecheck(story, labels["loop-recheck"], readText(stateFile(story.meta.worktree)), outcome.kind === "completed");
          }
          return;
        }
        trackRereads(init, story, labels, event);
        // Its Implement turn was stopped for an advisor: this turn end is that stop, not a stall to act on.
        if (story.meta.advisor_agent && story.meta.agent === event.agentId) return;
        if (labelStep(labels) === "fix") {
          if (outcome.kind === "completed") await finishFix(ctx, story, init);
          return;
        }
        // Only the story's current step (and cycle, or parent) moves it on; an older session talking doesn't.
        if (labels["loop-step"] !== story.meta.step) return;
        if ((labels["loop-cycle"] ?? "") !== (story.meta.cycle ?? "")) return;
        if ((labels["loop-cycles"] ?? "") !== (story.meta.cycles ?? "")) return;
        // The cost ceiling (3x the cap): a story at or over it blocks before anything new starts. This turn's cost is the
        // agent's live figure, since the context watch may not have written its row yet. A story that is
        // already blocked keeps the block it has, so Retry still knows what to redo.
        if (ctx.readCost && story.meta.status !== "pr-open" && story.meta.status !== "blocked") {
          const live = refreshed?.lastUsage?.totalCostUsd;
          const spent = storyCost(
            await ctx.readCost.rows(),
            { initiative: labels["loop-initiative"], story: story.id, phase: storyPhase(story.path) },
            typeof live === "number" ? { agentId: event.agentId, costUsd: live } : undefined,
          );
          const cap = storyCap(story.meta, await ctx.readCost.cap());
          if (spent !== null && cap > 0 && spent >= cap * 3) {
            recordDecision(story, { kind: "cost", text: `${story.id} hit 3x its cost cap ($${spent.toFixed(2)} of ${budgetMoney(cap)}); the loop stopped it`, by: "policy", why: `spend $${spent.toFixed(2)} reached 3x the ${budgetMoney(cap)} cap` });
            block(story, `cost cap ($${spent.toFixed(2)} of ${budgetMoney(cap)})`, "cost-ceiling", "cost-cap", true, undefined, "cost-ceiling");
            ctx.onCostCap?.(event.agentId);
            return;
          }
          // At 1x the story keeps going: the first turn end past it logs one line and records the spend.
          if (spent !== null && cap > 0 && spent >= cap && !story.meta.cap_passed) {
            writeFrontmatter(story.path, { cap_passed: spent.toFixed(2) });
            recordDecision(story, { kind: "cost", text: `${story.id} passed its cost cap ($${spent.toFixed(2)} of ${budgetMoney(cap)}); it keeps going until 3x the cap`, by: "policy", why: "spend passed the cap; the story keeps going until 3x the cap" });
          }
        }
        // A failed turn is retried by the tick, which gives a rate limit or outage time to clear. One
        // that hit the plan's usage limit waits for the reset instead, and isn't a retry.
        if (outcome.kind === "failed") {
          if (story.meta.agent === event.agentId && SUPERVISED.has(story.meta.status ?? "")) {
            const resumeAt = usageLimitResumeAt(outcome.message, new Date());
            writeFrontmatter(
              story.path,
              resumeAt
                ? { paused_until: resumeAt.toISOString(), stalled: null, stalled_cause: null }
                : { stalled: `Its last turn failed: ${outcome.message}`, stalled_cause: causeOf({ error: outcome.message }) },
            );
            if (resumeAt) recordDecision(story, { kind: "note", text: `Loop paused ${story.id} (usage limit)`, by: "policy", why: "the turn failed on a usage limit" });
          }
          return;
        }
        const retried = await reconcile(ctx, loopHost, await ctx.readConfig(), init, phaseDir, story, true);
        // Still running its step after the turn: the session stopped without its marker.
        const after = readStoryFiles(phaseDir).find((item) => item.id === story.id);
        const state = after?.meta.worktree ? readText(stateFile(after.meta.worktree)) : "";
        if (
          !retried &&
          after?.meta.agent === event.agentId &&
          after.meta.worktree &&
          SUPERVISED.has(after.meta.status ?? "") &&
          SUPERVISED_STEPS.has(stepOf(after.meta.worktree, after.meta.step)) &&
          readMarker(state).marker === `${stepOf(after.meta.worktree, after.meta.step)}-running`
        ) {
          const turn = turnItems(event.timeline);
          // A parent that ticked a cycle since the last turn end is making progress: its recovery tally starts
          // over. One whose turn ended on a subagent call is waiting on it, and that isn't a stall until
          // the wait outlasts SUBAGENT_WAIT_MS (supervise).
          const ticked = readCycles(state).filter((cycle) => cycle.done).length;
          const before = Number(after.meta.ticked_cycles) || 0;
          const lastCall = turn.filter((item) => item.type === "tool_call").at(-1);
          const waiting = lastCall?.detail?.type === "sub_agent";
          writeFrontmatter(after.path, {
            ...(ticked !== before ? { ticked_cycles: ticked || null } : {}),
            ...(ticked > before ? { cause_tally: null } : {}),
            waiting_subagent_since: waiting ? new Date().toISOString() : null,
          });
          // Claude Code can end the turn normally with the plan limit as its only reply, rather than
          // failing it: that waits for the reset like a failed turn would, and isn't a stall. Only its
          // own notice counts, not a reply that talks about limits. It comes from Claude Code, so the
          // pause is for Claude and gates by provider rather than holding every story.
          const reply = turn
            .filter((item): item is ToolItem & { text: string } => item.type === "assistant_message" && typeof (item as { text?: unknown }).text === "string")
            .at(-1)?.text;
          const resumeAt = reply ? limitNotice(reply, new Date()) : null;
          if (resumeAt) {
            writeFrontmatter(after.path, { paused_until: resumeAt.toISOString(), paused_for: limitNoticeProvider(reply ?? "") ?? "claude", stalled: null, stalled_cause: null });
            recordDecision(after, { kind: "note", text: `Loop paused ${after.id} (usage limit)`, by: "policy", why: "the agent reported a usage limit" });
            return;
          }
          const { evidence, signal } = carryStuck(after.path, after.meta, turn, {
            step: after.meta.step ?? null,
            subagents: after.meta.cycles === "subagents",
            stuckTurns: (await ctx.readConfig()).stuckTurns,
          });
          if (evidence) {
            const sent = await recover(ctx, after, signal ? causeOf({ signal }) : "idle", {
              reason: `You look stuck: ${evidence}.`, blockReason: `stuck: ${evidence}`, kind: "stuck", signal: signal ?? undefined, turn: "idle", loop: { init, phaseDir },
            });
            // Unsent, the session would sit idle with nothing for the tick to act on: stall it too.
            if (sent === false) writeFrontmatter(after.path, { stalled: `You look stuck: ${evidence}.`, stalled_cause: null });
          } else {
            // A spell that has ended (its counters were running, the turn shows none) is progress: the stuck
            // causes start over. A stall with no spell keeps its idle count.
            const { idle_turns, fail_runs, ceremony_turns, fail_tests } = after.meta;
            if (idle_turns || fail_runs || ceremony_turns || fail_tests) clearStuckTally(after);
            if (!waiting) writeFrontmatter(after.path, { stalled: "It ended its turn without writing the step's marker.", stalled_cause: null });
          }
        }
        await advance(ctx, loopHost, await ctx.readConfig(), init);
      });
    },

    // A step session asked for permission: the story blocks until it's answered, so it shows as
    // needing you. It keeps its slot, since its session is still open.
    onPermissionRequested(loopHost: LoopHost, event: LoopPermissionRequested) {
      ctx.host = loopHost;
      return ctx.serial(async () => {
        const session = await loopHost.refreshSession(event.agentId);
        const found = labelledStory(session?.labels ?? {});
        if (!found || found.story.meta.agent !== event.agentId || !SUPERVISED.has(found.story.meta.status ?? "")) return;
        if (await adopted(ctx, found.init, found.story)) return;
        block(found.story, `Waiting on permission: ${event.request.title || event.request.name}. Answer it in the session.`, "permission", undefined, false);
        writeFrontmatter(found.story.path, { waiting_on: PERMISSION });
      });
    },

    // The permission was answered: the story goes back to the step it was on.
    onPermissionResolved(loopHost: LoopHost, event: LoopPermissionResolved) {
      ctx.host = loopHost;
      return ctx.serial(async () => {
        const session = await loopHost.refreshSession(event.agentId);
        const found = labelledStory(session?.labels ?? {});
        const meta = found?.story.meta;
        if (!found || !meta || meta.waiting_on !== PERMISSION || meta.agent !== event.agentId) return;
        if (await adopted(ctx, found.init, found.story)) return;
        writeFrontmatter(found.story.path, {
          status: meta.blocked_from || "todo",
          blocked_reason: null,
          blocked_from: null,
          blocked_at: null,
          block_cause: null,
          waiting_on: null,
        });
      });
    },
  };
}
