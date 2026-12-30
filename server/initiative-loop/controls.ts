import { basename, dirname, join } from "node:path";
import { phaseLabel } from "../../shared/orchestration";
import { PHASE_FILE, writeFrontmatter } from "../harness-layout";
import type { LoopHost } from "../../shared/loop-host";
import { STEP_LABELS, readCycles, readFindings, readMarker, reviewLimit, roundLimitBlock, type LoopStep } from "../../shared/story-method";
import type { StuckSignal } from "../../shared/stuck";
import { budgetMoney } from "../../shared/stats-strip";
import { storyCost } from "../context-telemetry";
import { loopRepoRoot } from "../factory-manager";
import { STUCK_CLEAR } from "../story-steps";
import { tunedReviewRounds } from "../tuning";
import { behaviourStep, edge, phaseOf, stepOf, treeOf } from "../story-tree";
import { recordDecision } from "../decision-log";
import { type StoryFile, type StoryRef, type Initiative, type BlockKind, type PhaseControlResult, type PhaseRef, type StoryControlResult, ACTIVE, SUPERVISED_STEPS, FACTORY_OWNS, readText, phaseDirs, phaseMeta, todoStories, stateFile, storyCap } from "./common";
import { initiativeAt, activePhase, phaseHeld, LEGACY_HOLD, adopted, locateStory, findStory, loopOnInitiatives, startable } from "./registry";
import { startStep, advance } from "./steps";
import { reopenFound, tick } from "./supervision";
import type { LoopContext } from "./context";

// The body of raiseCapTo, run on the chain by its callers.
// The body of raiseCapTo, run on the chain by its callers.
export async function raiseCapTo(ctx: LoopContext, input: StoryRef, capUsd: number): Promise<{ error: string | null }> {
  const found = locateStory(input);
  const story = found?.story;
  const kind = story?.meta.block_kind;
  if (!found || !story || !ctx.readCost || story.meta.status !== "blocked" || (kind !== "cost-cap" && kind !== "cost-cap-left")) {
    return { error: `${input.storyId} isn't blocked on a cost cap.` };
  }
  if (!story.meta.blocked_from) return { error: `${story.id} has no step to go back to.` };
  if (await adopted(ctx, found.init, story)) return { error: FACTORY_OWNS(story) };
  const spent = storyCost(await ctx.readCost.rows(), { initiative: found.init.slug, story: story.id, phase: basename(dirname(dirname(story.path))) }) ?? 0;
  if (!(capUsd > spent)) return { error: `${story.id}'s cap must be above its spend of ${spent.toFixed(2)}.` };
  writeFrontmatter(story.path, {
    cost_cap_usd: capUsd,
    status: story.meta.blocked_from,
    blocked_reason: null,
    blocked_from: null,
    blocked_at: null,
    block_kind: null,
    block_cause: null,
    waiting_on: null,
    stalled: null,
    paused_until: null,
    paused_for: null,
    cause_tally: null,
    backoff_until: null,
    stalled_cause: null,
    cap_passed: null,
  });
  return { error: null };
}

// Runs inside the serial chain. `phase` is the phase folder name.
// Runs inside the serial chain. `phase` is the phase folder name.
export function setPhaseHold(input: PhaseRef, on: boolean): PhaseControlResult {
  let init: Initiative;
  try {
    init = initiativeAt(input.repo, input.initiative);
  } catch {
    return { error: `${input.initiative} isn't on that board.`, held: false };
  }
  const phaseDir = phaseDirs(init).find((dir) => basename(dir) === input.phase);
  if (!phaseDir) return { error: `${input.phase} isn't a phase of ${input.initiative}.`, held: false };
  const held = phaseHeld(phaseDir);
  const label = phaseLabel(phaseMeta(phaseDir).phase ?? "");
  if (on && held) return { error: `${label} is already held.`, held };
  if (on) {
    writeFrontmatter(join(phaseDir, PHASE_FILE), { hold: "true" });
    return { error: null, held: true };
  }
  // Release: drop the field, and the legacy marker where it is exactly `hold`. Real dependencies stay.
  const fieldHold = phaseMeta(phaseDir).hold?.trim().toLowerCase() === "true";
  const realDependencies: { storyId: string; blockedBy: string }[] = [];
  const legacy: StoryFile[] = [];
  for (const story of todoStories(phaseDir)) {
    const blockedBy = story.meta.blocked_by?.trim();
    if (!blockedBy) continue;
    if (blockedBy === LEGACY_HOLD) legacy.push(story);
    else realDependencies.push({ storyId: story.id, blockedBy });
  }
  // Nothing to release. Say which stories only wait on a real dependency, so the answer doesn't contradict a ⚑.
  if (!fieldHold && legacy.length === 0) {
    const waits = realDependencies.map((d) => `${d.storyId}: ${d.blockedBy}`).join("; ");
    return { error: `${label} isn't held${waits ? `; it only waits on real dependencies (${waits})` : ""}.`, held, realDependencies };
  }
  if (fieldHold) writeFrontmatter(join(phaseDir, PHASE_FILE), { hold: null });
  for (const story of legacy) writeFrontmatter(story.path, { blocked_by: null });
  return { error: null, held: phaseHeld(phaseDir), realDependencies };
}

// Runs inside the serial chain: one field on a story that is still todo.
export function writeTodoStory(input: StoryRef, fields: Record<string, string>): StoryControlResult {
  const story = findStory(input);
  if (!story) return { error: `${input.storyId} isn't on that board.`, status: null };
  const status = story.meta.status || "todo";
  if (status !== "todo") return { error: `${story.id} is now ${status}, not new.`, status };
  writeFrontmatter(story.path, fields);
  return { error: null, status };
}

export function controlMethods(ctx: LoopContext) {
  return {
    // A story's gate fields, from whichever phase holds it; null when the initiative or story isn't there.
    gateStory(input: StoryRef) {
      return ctx.serial(async () => {
        const story = findStory(input);
        if (!story) return null;
        return {
          status: story.meta.status ?? "",
          agent: story.meta.agent || null,
          waitingOn: story.meta.waiting_on || null,
          title: story.meta.title || null,
          blockKind: (story.meta.block_kind || null) as BlockKind | null,
          stuckSignal: (story.meta.stuck_signal || null) as StuckSignal | null,
          pausedUntil: story.meta.paused_until || null,
          blockedReason: story.meta.blocked_reason || null,
          pr: story.meta.pr || null,
          branch: story.meta.branch || null,
          base: story.meta.base || null,
        };
      });
    },

    // Whether a factory slice names the story, so the tick owns it; false when the story isn't there.
    adopted(input: StoryRef): Promise<boolean> {
      return ctx.serial(async () => {
        const found = locateStory(input);
        return found ? adopted(ctx, found.init, found.story) : false;
      });
    },

    // Whether the story's step marker is still `<step>-running`; false when there is no step or worktree.
    stepRunning(input: StoryRef): Promise<boolean> {
      return ctx.serial(async () => {
        const meta = findStory(input)?.meta;
        if (!meta?.step || !meta.worktree) return false;
        return readMarker(readText(stateFile(meta.worktree))).marker === `${stepOf(meta.worktree, meta.step)}-running`;
      });
    },

    // A gate action got the agent going again: the story goes back to the step it blocked from, with
    // its recovery tally reset, so the marker flow and supervision pick it up. A CI block gets a fresh fix
    // budget, and a step block's marker goes back to running so reconcile doesn't block it again.
    // Only a blocked story that knows where it came from moves; anything else is left alone.
    reopen(input: StoryRef): Promise<void> {
      return ctx.serial(async () => {
        await reopenFound(ctx, locateStory(input));
      });
    },

    // Resume agent on a stuck block: reopens like `reopen`, then acknowledges the signal that blocked it
    // (reopen clears the stuck fields, so the ack goes after). Anything but a stuck block is refused with
    // the story's state and left alone. A block from before `stuck_signal` existed resumes with no ack.
    resumeStuck(input: StoryRef): Promise<{ error: string | null; signal: StuckSignal | null }> {
      return ctx.serial(async () => {
        const found = locateStory(input);
        if (!found) return { error: `${input.storyId} isn't on that board.`, signal: null };
        const { id, meta } = found.story;
        if (meta.status !== "blocked") return { error: `${id} is now ${meta.status ?? "unknown"}, not blocked.`, signal: null };
        if (meta.block_kind !== "stuck") return { error: `${id} is blocked on ${meta.block_kind || "something else"}, not stuck.`, signal: null };
        const signal = (meta.stuck_signal || null) as StuckSignal | null;
        if (!(await reopenFound(ctx, found))) return { error: `${id} can't be resumed from here.`, signal: null };
        if (signal) writeFrontmatter(found.story.path, { stuck_ack: signal });
        return { error: null, signal };
      });
    },

    // Pause after step: marks (or unmarks) a running story so reconcile stops at its next step boundary.
    // Anything not running is refused with its current state and left alone.
    setPauseAfterStep(input: StoryRef, on: boolean): Promise<StoryControlResult> {
      return ctx.serial(async () => {
        const story = findStory(input);
        if (!story) return { error: `${input.storyId} isn't on that board.`, status: null };
        const status = story.meta.status ?? null;
        if (!ACTIVE.has(status ?? "")) return { error: `${story.id} is now ${status ?? "unknown"}, not running.`, status };
        // reconcile never pauses at the PR step, so a mark there would only linger into a later fix round.
        if (on && (stepOf(story.meta.worktree, story.meta.step) === "pr" || status === "pr-open")) return { error: `${story.id} is at its PR step, which can't be paused after.`, status };
        writeFrontmatter(story.path, { pause_after_step: on ? "true" : null });
        return { error: null, status };
      });
    },

    // Hold phase: writes `hold: true` to the phase's phase.md so advance starts nothing there. A phase
    // that is already held is refused. Both answers carry the phase's current state.
    holdPhase(input: PhaseRef): Promise<PhaseControlResult> {
      return ctx.serial(async () => setPhaseHold(input, true));
    },

    // Release phase: clears the hold. A phase that isn't held is refused. The next tick starts its stories.
    releasePhase(input: PhaseRef): Promise<PhaseControlResult> {
      return ctx.serial(async () => setPhaseHold(input, false));
    },

    // Keep on a New-story card: marks the story seen. Only a todo story can be kept; one that moved on is refused.
    markDiscovered(input: StoryRef): Promise<StoryControlResult> {
      return ctx.serial(async () => writeTodoStory(input, { discovered_seen: "true" }));
    },

    // Hold story on a New-story card: `hold: true` makes `advance` skip it. Same refusal as Keep.
    holdStory(input: StoryRef): Promise<StoryControlResult> {
      return ctx.serial(async () => writeTodoStory(input, { hold: "true" }));
    },

    // The ids of the stories that would start in a phase now (once released, if it is held): ready ones that fit
    // the free slots. `parallel` defaults to the loop's setting; the Control Room passes a proposed value.
    async wouldStart(input: PhaseRef, parallel?: number): Promise<string[]> {
      const limit = parallel ?? (await ctx.readConfig()).parallel;
      return ctx.serial(async () => {
        const init = initiativeAt(input.repo, input.initiative);
        const phaseDir = phaseDirs(init).find((dir) => basename(dir) === input.phase);
        if (!phaseDir) return [];
        return startable(ctx, init, phaseDir, limit, true);
      });
    },

    // The ids a proposed parallel value would start now across every loop-on initiative: each one's active
    // phase, unless it is held. Same rule as `fill`, so the confirm lists exactly what starts.
    async wouldStartAll(parallel: number): Promise<string[]> {
      return ctx.serial(async () => {
        const ids: string[] = [];
        for (const init of loopOnInitiatives(ctx)) {
          const { phaseDir, done } = activePhase(init);
          if (done || !phaseDir || phaseHeld(phaseDir)) continue;
          ids.push(...(await startable(ctx, init, phaseDir, parallel, false)));
        }
        return ids;
      });
    },

    // One advance per loop-on initiative, so a raised parallel value starts its stories now, not at the next tick.
    // Returns the ids it started. Without the Paseo host it does nothing and the next tick fills.
    fill(): Promise<string[]> {
      const loopHost = ctx.host;
      if (!loopHost) return Promise.resolve([]);
      return ctx.serial(async () => {
        const config = await ctx.readConfig();
        const started: string[] = [];
        for (const init of loopOnInitiatives(ctx)) {
          try {
            started.push(...(await advance(ctx, loopHost, config, init)).started.map((item) => item.story));
          } catch (error) {
            console.warn("orchestrator: initiative loop fill", init.slug, error);
          }
        }
        return started;
      });
    },

    // Pause story on a stuck card: the stopped story becomes a manager pause, keeping where it blocked from.
    pauseStory(input: StoryRef): Promise<StoryControlResult> {
      return ctx.serial(async () => {
        const story = findStory(input);
        if (!story) return { error: `${input.storyId} isn't on that board.`, status: null };
        const { status, block_kind: kind } = story.meta;
        if (status !== "blocked" || kind !== "stuck") {
          return { error: `${story.id} is ${status === "blocked" ? `blocked on ${kind || "something else"}` : (status ?? "unknown")}, not stuck.`, status: status ?? null };
        }
        // Keep the stuck signal: Resume acknowledges it, as Resume agent does, so the story isn't blocked again for the same signal.
        writeFrontmatter(story.path, { ...STUCK_CLEAR, block_kind: "manager-pause", block_cause: "paused", stuck_signal: story.meta.stuck_signal || null });
        return { error: null, status: "blocked" };
      });
    },

    // Resume on a manager pause: reopens like `reopen`, then one tick so the next step starts at once.
    async resumeManagerPause(input: StoryRef): Promise<StoryControlResult> {
      const result = await ctx.serial(async (): Promise<StoryControlResult> => {
        const found = locateStory(input);
        if (!found) return { error: `${input.storyId} isn't on that board.`, status: null };
        const { id, meta } = found.story;
        const status = meta.status ?? null;
        if (status !== "blocked" || meta.block_kind !== "manager-pause") {
          return { error: `${id} is ${status === "blocked" ? `blocked on ${meta.block_kind || "something else"}` : (status ?? "unknown")}, not paused.`, status };
        }
        const signal = (meta.stuck_signal || null) as StuckSignal | null;
        if (!(await reopenFound(ctx, found))) return { error: `${id} can't be resumed from here.`, status };
        // A pause that began on a stuck block: acknowledge the signal, as Resume agent does.
        if (signal) writeFrontmatter(found.story.path, { stuck_ack: signal });
        return { error: null, status: found.story.meta.blocked_from ?? null };
      });
      if (!result.error) await tick(ctx);
      return result;
    },

    // Resume now: clears a usage pause whose reset has passed. A pause that is unset or still ahead is refused.
    clearPause(input: StoryRef): Promise<{ error: string | null }> {
      return ctx.serial(async () => {
        const story = findStory(input);
        if (!story) return { error: `${input.storyId} isn't on that board.` };
        const until = Date.parse(story.meta.paused_until ?? "");
        if (Number.isNaN(until)) return { error: `${story.id} isn't paused.` };
        if (Date.now() < until) return { error: `${story.id}'s usage pause hasn't reset yet.` };
        writeFrontmatter(story.path, { paused_until: null, paused_for: null });
        recordDecision(story, { kind: "note", text: `Loop resumed ${story.id}`, by: "plugin", why: "the usage pause had reset, so the story was cleared to run" });
        return { error: null };
      });
    },

    // Continue on a cost-cap block (or Retry on one that was left): the story's cap goes up by the base
    // cap and the story goes back to the step it blocked from. The state.md marker is left as it is, so
    // the caller decides whether anything needs waking. Any other block is refused and left alone.
    raiseCap(input: StoryRef): Promise<void> {
      return ctx.serial(async () => {
        const story = locateStory(input)?.story;
        if (!story || !ctx.readCost) return;
        const base = await ctx.readCost.cap();
        await raiseCapTo(ctx, input, storyCap(story.meta, base) + base);
      });
    },

    // Raise the story's cap to the chosen figure and reopen it. A cap at or below what the story has spent
    // (storyCost over the telemetry rows, as the cap check reads it) and a story not blocked on a cost cap
    // are refused and left alone.
    raiseCapTo(input: StoryRef, capUsd: number): Promise<{ error: string | null }> {
      return ctx.serial(() => raiseCapTo(ctx, input, capUsd));
    },

    // The story's cap and the base cap, for the confirm; null when the story or the cost reads are missing.
    async capInfo(input: StoryRef): Promise<{ capUsd: number; baseUsd: number } | null> {
      const story = locateStory(input)?.story;
      if (!story || !ctx.readCost) return null;
      const baseUsd = await ctx.readCost.cap();
      return { capUsd: storyCap(story.meta, baseUsd), baseUsd };
    },

    // The story's round, its limit with any granted rounds, and its open blocking findings, for the confirm.
    async roundInfo(input: StoryRef): Promise<{ round: number; limit: number; findings: string[] } | null> {
      const found = locateStory(input);
      if (!found) return null;
      const { init, story } = found;
      const { meta, meta: { worktree } } = story;
      const state = worktree ? readText(stateFile(worktree)) : "";
      const findings = readFindings(state)
        .filter((finding) => !finding.done && finding.severity === "blocking")
        .map((finding) => finding.text);
      return { round: Number(meta.round) || 1, limit: reviewLimit(tunedReviewRounds(loopRepoRoot(worktree ?? null, init.root), (await ctx.readConfig()).reviewRounds, meta.memory_arm), meta.extra_rounds), findings };
    },

    // Grant one more review round: only a story blocked at the round limit (a step block on Review whose reason
    // is afterReview's round-limit wording). Writes extra_rounds + 1, then starts Implement for the next round;
    // startStep clears the block, and the prompt for a later round works from ## Review findings.
    grantRound(loopHost: LoopHost, input: StoryRef): Promise<{ error: string | null }> {
      ctx.host = loopHost;
      return ctx.serial(async () => {
        const found = locateStory(input);
        if (!found) return { error: `${input.storyId} isn't on that board.` };
        const { init, phaseDir, story } = found;
        const { meta } = story;
        if (meta.status !== "blocked" || meta.block_kind !== "step" || stepOf(meta.worktree, meta.step) !== "review" || !roundLimitBlock(meta.blocked_reason ?? "")) {
          return { error: `${story.id} isn't blocked at the review round limit.` };
        }
        if (await adopted(ctx, init, story)) return { error: FACTORY_OWNS(story) };
        const before = Math.floor(Number(meta.extra_rounds)) || 0;
        const round = (Number(meta.round) || 1) + 1;
        // Written first, and put back when no agent started, so a refused or failed start
        // never counts a round the person didn't get.
        writeFrontmatter(story.path, { extra_rounds: before + 1 });
        try {
          const tree = meta.worktree ? treeOf(meta.worktree) : null, to = tree && phaseOf(tree, edge(tree, meta.step ?? "", "fail") ?? "");
          const agentId = await startStep(ctx, loopHost, await ctx.readConfig(), init, phaseDir, story, (to && behaviourStep(to.kind)) || "implement", round, { phase: to?.id });
          if (agentId) return { error: null };
          writeFrontmatter(story.path, { extra_rounds: before });
          return { error: `${story.id}'s Implement is already starting.` };
        } catch (cause) {
          writeFrontmatter(story.path, { extra_rounds: before });
          return { error: cause instanceof Error ? cause.message : String(cause) };
        }
      });
    },

    // Leave stopped on a cost-cap block: it stays blocked on the board but is marked as left, so it
    // drops out of Needs you. Only a story blocked on a cost cap is touched.
    leaveStopped(input: StoryRef): Promise<void> {
      return ctx.serial(async () => {
        const story = findStory(input);
        if (story?.meta.status !== "blocked" || story.meta.block_kind !== "cost-cap") return;
        writeFrontmatter(story.path, { block_kind: "cost-cap-left" });
      });
    },

    // Retry on a blocked step whose session ended or is gone: the step starts again in a fresh session,
    // same step, round and cycle, as supervise does for a dead session. startStep clears the block.
    // Anything but a blocked agent step is refused and left alone; startStep's own error comes back as is.
    // `stuckAck` writes the acknowledgement after the new step starts (startStep clears it); `paused` lets a
    // non-blocked story whose usage pause has passed start a fresh step.
    retryStep(
      loopHost: LoopHost,
      input: StoryRef,
      options: { stuckAck?: StuckSignal | null; stuckOnly?: boolean; paused?: boolean; capUsd?: number } = {},
    ): Promise<{ ok: boolean; error: string | null; agentId: string | null }> {
      ctx.host = loopHost;
      return ctx.serial(async () => {
        const found = locateStory(input);
        if (!found) return { ok: false, error: `${input.storyId} isn't on that board.`, agentId: null };
        const { init, phaseDir, story } = found;
        const { meta } = story;
        if (await adopted(ctx, init, story)) return { ok: false, error: FACTORY_OWNS(story), agentId: null };
        const pauseOver = options.paused && Date.parse(meta.paused_until ?? "") <= Date.now();
        if (meta.status !== "blocked" && !pauseOver) return { ok: false, error: `${story.id} isn't blocked.`, agentId: null };
        if (options.stuckOnly && meta.block_kind !== "stuck") {
          return { ok: false, error: `${story.id} is blocked on ${meta.block_kind || "something else"}, not stuck.`, agentId: null };
        }
        const stuckAck = options.stuckOnly ? ((meta.stuck_signal || null) as StuckSignal | null) : (options.stuckAck ?? null);
        const step = stepOf(meta.worktree, meta.step) as LoopStep;
        if (!SUPERVISED_STEPS.has(step)) {
          return { ok: false, error: `${story.id} has no step to start again.`, agentId: null };
        }
        // A cost-cap block raises its cap first, so the fresh step isn't blocked again on its first turn end.
        if (ctx.readCost && (meta.block_kind === "cost-cap" || meta.block_kind === "cost-cap-left")) {
          const base = await ctx.readCost.cap();
          const spent = storyCost(await ctx.readCost.rows(), { initiative: init.slug, story: story.id, phase: basename(dirname(dirname(story.path))) }) ?? 0;
          if (options.capUsd !== undefined && !(options.capUsd > spent)) {
            return { ok: false, error: `${story.id}'s cap must be above its spend of ${spent.toFixed(2)}.`, agentId: null };
          }
          const raised = options.capUsd ?? storyCap(story.meta, base) + base;
          writeFrontmatter(story.path, { cost_cap_usd: raised });
          // The default raise is the loop's own; a cap a person typed is theirs.
          if (options.capUsd === undefined) recordDecision(story, { kind: "cost", text: `Loop raised ${story.id}'s cap to ${budgetMoney(raised)} before retrying`, by: "policy", why: "the cost cap was reached; the loop raised it by the base cap" });
          else recordDecision(story, { kind: "cost", text: `You raised ${story.id}'s cap to ${budgetMoney(raised)} before retrying`, by: "you", why: "you typed a new cap above its spend" });
        }
        try {
          const state = meta.worktree ? readText(stateFile(meta.worktree)) : "";
          const cycle = meta.cycle ? readCycles(state).find((item) => String(item.number) === meta.cycle) : undefined;
          const cycles = meta.cycles === "subagents" ? readCycles(state).filter((item) => !item.done) : undefined;
          const agentId = await startStep(ctx, loopHost, await ctx.readConfig(), init, phaseDir, story, step, Number(meta.round) || 1, {
            cycle,
            cycles,
            retry: new Date().toISOString(),
            phase: meta.step,
          });
          if (!agentId) return { ok: false, error: `${story.id}'s ${STEP_LABELS[step]} is already starting.`, agentId: null };
          if (stuckAck) writeFrontmatter(story.path, { stuck_ack: stuckAck });
          return { ok: true, error: null, agentId };
        } catch (cause) {
          return { ok: false, error: cause instanceof Error ? cause.message : String(cause), agentId: null };
        }
      });
    },
  };
}
