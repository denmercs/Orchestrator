import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { storyKey } from "../factory/layout";
import type { AgentCreateConfig } from "../../shared/agent-runner";
import type { LoopConfig } from "../../shared/initiative-loop";
import { causeOf } from "../block-cause";
import { branchName } from "../../shared/naming";
import { phaseLabel } from "../../shared/orchestration";
import { DEFAULT_PHASES, STEP_PHASES, stepSkills } from "../../shared/pipeline";
import { withShapeSkills } from "../../shared/story-shape";
import { loadExplicitPhaseConfig, profilesFromConfigGet, withProductPlanReviewStepConfig } from "../agent-runner";
import { claudeOnlyStepConfig, isOrchestratorRepo, loopRepoRoot, orchestratorStepConfig, usesProductPlanReviewDefaults } from "../factory/manager";
import { repoKnownMistakes, repoReviewMode, repoSecondReview } from "../repo-pipeline";
import { secondReviewPaths } from "../second-review";
import { excludeHarness, initiativeLoopState, readStoryFiles, writeFrontmatter, slugOf } from "../harness-layout";
import { STEP_LABELS, parseSkills, readSection, seedState, type Cycle, type LoopStep } from "../../shared/story-method";
import { MARK, launchStep, repoPhases } from "../story-steps";
import { skillPaths } from "../skill-sources";
import { uniqueBranch } from "../story-git";
import { clockTime, providerName } from "../../shared/plan-usage";
import { stepMemory } from "../step-memory";
import { relatedForPlan } from "../related-story";
import { expectedResultFor } from "./story-targets";
import { guardHome, guardModel } from "../guardrail-calls";
import type { LoopHost } from "../../shared/loop-host";
import { inHoldWindow, planLimitUntil } from "../usage-limit";
import { beginStory, snapshotPhase } from "../story-tree";
import { runAcceptance } from "../phase-acceptance";
import { recordDecision } from "../decision-log";
import { type StoryFile, type Initiative, KIND, isMerged, ACTIVE, PERMISSION, profilesOf, phaseMeta, baseBranch, storyContext, stateFile, readText, block } from "./common";
import { activePhase, phaseHeld, readyStories, adoptedSet } from "./registry";
import type { LoopContext } from "./context";

// Brings `limits` up to date from Paseo's live plan usage. A daemon that can't answer leaves it as it
// was, except that a limit whose reset has passed is dropped: nothing can renew it.
export async function refreshLimits(ctx: LoopContext, loopHost: LoopHost) {
  ctx.stepProviders.clear();
  const { providers } = await loopHost.readPlanUsage();
  if (!providers) {
    for (const [id, limit] of [...ctx.limits]) if (limit.until <= Date.now()) ctx.limits.delete(id);
    return;
  }
  const now = new Date();
  const limited = new Set<string>();
  for (const usage of providers) {
    const until = planLimitUntil(usage, now);
    if (!until) continue;
    limited.add(usage.providerId);
    const since = ctx.limits.get(usage.providerId)?.since ?? now.getTime();
    ctx.limits.set(usage.providerId, { since, until: until.getTime() });
  }
  for (const id of [...ctx.limits.keys()]) if (!limited.has(id)) ctx.limits.delete(id);
}

// The provider a step will start on: the pipeline phase's profile (the host phases, then the repo's
// `.orchestrator/pipeline.json` in `cwd` when that checkout exists), else the runner config `readAgentConfig`
// returns. The same lookup `startStep` uses, so a Plan set to Cursor isn't gated by a Claude window.
// Null when the runner config can't be read. A model-qualified provider ("cursor/grok-4.7") counts as its provider.
// The full agent config a step starts with (the resolution above); null when the runner config can't be read.
export async function stepAgentConfig(
  ctx: LoopContext,
  loopHost: LoopHost,
  config: LoopConfig,
  step: LoopStep,
  cwd: string | null,
  loopRepo: string | null = null,
  slug: string | null = null,
) {
  let fallback: AgentCreateConfig;
  try {
    fallback = await ctx.readAgentConfig(loopHost, step, config);
  } catch {
    return null;
  }
  const piped = await ctx.readPipeline().catch(() => ({ phases: DEFAULT_PHASES, sources: [] }));
  const phases = repoPhases(piped.phases, cwd);
  const explicitConfig = await loadExplicitPhaseConfig(
    profilesOf(loopHost),
    phases.find((phase) => phase.id === STEP_PHASES[step])?.profile,
  );
  let agentConfig = explicitConfig ?? fallback;
  const root = loopRepoRoot(cwd, loopRepo);
  if (!explicitConfig) {
    if (root && usesProductPlanReviewDefaults(root)) {
      try {
        agentConfig = withProductPlanReviewStepConfig(
          true,
          step,
          profilesFromConfigGet(await loopHost.readRunnerProfiles()),
          agentConfig,
        );
      } catch {
        // keep pipeline / loop fallback
      }
    }
    if (root && isOrchestratorRepo(root)) {
      try {
        agentConfig = await orchestratorStepConfig(step, root, profilesOf(loopHost), agentConfig);
      } catch {
        // keep earlier config
      }
    }
  }
  return claudeOnlyStepConfig(step, loopRepo ?? root, slug) ?? agentConfig;
}

export async function stepProviderId(
  ctx: LoopContext,
  loopHost: LoopHost,
  config: LoopConfig,
  step: LoopStep,
  cwd: string | null,
  loopRepo: string | null = null,
  slug: string | null = null,
) {
  const agentConfig = await stepAgentConfig(ctx, loopHost, config, step, cwd, loopRepo, slug);
  return agentConfig?.provider.split("/")[0] || null;
}

// The plan limit the provider a step will start on is at, or null when it isn't (or its config can't be read).
// `cwd` is the checkout whose pipeline file applies: the repo for a story that has no worktree yet, the
// worktree once it does. A model-qualified provider ("claude/opus") is gated by its provider's limit.
export async function limitFor(
  ctx: LoopContext,
  loopHost: LoopHost,
  config: LoopConfig,
  step: LoopStep,
  cwd: string | null = null,
  loopRepo: string | null = null,
  slug: string | null = null,
) {
  if (!ctx.limits.size) return null;
  const key = `${step}\0${cwd ?? ""}\0${loopRepo ?? ""}\0${slug ?? ""}`;
  if (!ctx.stepProviders.has(key)) ctx.stepProviders.set(key, await stepProviderId(ctx, loopHost, config, step, cwd, loopRepo, slug));
  const provider = ctx.stepProviders.get(key);
  const limit = provider ? ctx.limits.get(provider) : undefined;
  // A limit that has reset no longer gates, even if the usage read hasn't confirmed it yet.
  return provider && limit && limit.until > Date.now() ? { provider, since: limit.since, until: new Date(limit.until) } : null;
}

export async function loopAgents(_ctx: LoopContext, loopHost: LoopHost) {
  return (await loopHost.listStepAgents()).filter((agent) => agent.labels?.kind === KIND);
}

// A resumed agent's skills line: the first prompt's, saved as `step_skills`. A story started
// before that field existed looks the paths up again, without copying.
export async function resumeSkills(ctx: LoopContext, step: LoopStep, meta: StoryFile["meta"], round: number) {
  if (meta.step_skills) return parseSkills(meta.step_skills);
  const piped = await ctx.readPipeline().catch(() => ({ phases: DEFAULT_PHASES, sources: [] }));
  const { sources } = piped;
  const phases = repoPhases(piped.phases, meta.worktree || null);
  const extras = withShapeSkills(stepSkills(step, phases, { mode: repoReviewMode(meta.worktree || null), round }), meta, step);
  if (!meta.worktree) return extras.map((skill) => ({ name: skill.name }));
  return skillPaths(meta.worktree, extras, sources);
}

export async function startStep(
  ctx: LoopContext,
  loopHost: LoopHost,
  config: LoopConfig,
  init: Initiative,
  phaseDir: string,
  story: StoryFile,
  step: LoopStep,
  round: number,
  // attempt: a supervised restart of a step whose session died; it keeps the story's retry count.
  // retry: a Retry from the board, labelled with its time so a closed earlier session doesn't match.
  extra: { failing?: string; cycle?: Cycle; cycles?: Cycle[]; attempt?: number; resumeLine?: string; retry?: string; advised?: boolean; phase?: string; second?: { profile: string; paths: string[] }; recheck?: string } = {},
) {
  const { workspace, worktree } = story.meta;
  if (!workspace || !worktree) throw new Error(`${story.id} has no workspace.`);
  // A second Review that comes back through a restart or a Retry still runs on its own profile.
  if (step === "review" && story.meta.second_review && !extra.second) {
    const secondBlock = repoSecondReview(worktree);
    if (!secondBlock) {
      block(story, "The second Review can't restart: this repo no longer has a secondReview block.", "guardrail", "step");
      return null;
    }
    extra = { ...extra, second: { profile: secondBlock.profile, paths: secondReviewPaths(worktree, story.meta.base || "origin/main") } };
  }
  const phase = snapshotPhase(worktree, extra.phase ?? step), labels: Record<string, string> = {
    kind: KIND,
    "loop-repo": init.root,
    "loop-initiative": init.slug,
    "loop-phase": basename(phaseDir),
    "loop-story": story.id,
    "loop-step": phase?.id ?? step, ...(phase ? { "loop-kind": phase.kind } : {}),
    "loop-round": String(round),
    ...(extra.cycle ? { "loop-cycle": String(extra.cycle.number) } : {}),
    ...(extra.cycles ? { "loop-cycles": "subagents" } : {}),
    ...(extra.attempt ? { "loop-attempt": String(extra.attempt) } : {}),
    ...(extra.retry ? { "loop-retry": extra.retry } : {}),
    ...(extra.advised ? { "loop-advised": "1" } : {}),
    // Also keeps the second Review's started-key apart from the first Review's.
    ...(extra.second ? { "loop-second": "1" } : {}),
    // A recheck of a PR head: keyed by the head, so a later head can be rechecked again.
    ...(extra.recheck ? { "loop-recheck": extra.recheck } : {}),
  };
  const key = Object.values(labels).join("|");
  // A recheck is guarded by `second_review_recheck` (a live session refuses), so an earlier one at this head
  // that ended without a verdict doesn't stop the button from starting another.
  if (!extra.recheck) {
    if (ctx.started.has(key)) return null;
    const existing = (await loopAgents(ctx, loopHost)).some((agent) =>
      Object.entries(labels).every(([name, value]) => agent.labels?.[name] === value),
    );
    if (existing) return null;
  }
  if (!(await guardModel(guardHome(ctx), loopHost, story, () => stepProviderId(ctx, loopHost, config, step, story.meta.worktree || null, init.root, init.slug), extra))) return null;
  ctx.started.add(key);
  try {
    const storyCtx = storyContext(init, phaseDir, story);
    // Every step start forgets the last step's loaded notes: a step that gets no brief (the second Review, an early return in stepMemory) must not be tracked against them.
    if (!extra.recheck) writeFrontmatter(story.path, { memory_step_loaded: null });
    // The memory brief: Plan, Implement, Review and Fix only, and not for the second Review or a recheck.
    const memory: Awaited<ReturnType<typeof stepMemory>> =
      ["plan", "implement", "review", "fix"].includes(step) && !extra.second && !extra.recheck
        ? await stepMemory({
            root: init.root,
            worktree,
            storyFile: story.path,
            story: `${init.slug}/${story.id}`,
            step,
            plan: readSection(readText(stateFile(worktree)), "Plan"),
            storyText: `${storyCtx.title}\n${storyCtx.body}`,
            cycle: extra.cycle?.number,
            failing: extra.failing,
            base: story.meta.base || "origin/main",
            // No injected seed means no seed: the app and the CLI loops wire the analyzer in; tests that build the loop directly do not.
            seed: ctx.seedMemory ?? (async () => {}),
            inflight: ctx.memorySeeds,
            knownMistakes: repoKnownMistakes(worktree),
          })
        : { brief: [], warnings: [] };
    // The expected result: Implement, Review and Fix only, and not for the second Review or a recheck. After the memory pass, which sets the holdout arm.
    const expected = !extra.second && !extra.recheck ? await expectedResultFor(ctx, init, story, worktree, step) : null;
    if (expected) writeFrontmatter(story.path, { expected_shown: "true" });
    // The previous related story: Plan only, after the memory pass, which sets the holdout arm.
    const related = step === "plan" && !extra.second && !extra.recheck ? relatedForPlan(worktree, story) : undefined;
    const agentId = await launchStep({
      api: profilesOf(loopHost),
      storyFile: story.path,
      worktree,
      ctx: storyCtx,
      step,
      phase,
      round,
      labels,
      readPipeline: ctx.readPipeline,
      readAgentConfig: () => ctx.readAgentConfig(loopHost, step, config),
      create: (spec) => loopHost.startStepAgent(workspace, spec),
      failing: extra.failing,
      // Implement after a failed Verify: read fresh, since the verdict was written a moment ago.
      verifyFailed: step === "implement" && (readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story).meta.verify === "failed",
      cycle: extra.cycle,
      cycles: extra.cycles,
      advised: extra.advised,
      attempt: extra.attempt,
      resumeLine: extra.resumeLine,
      second: extra.second,
      routeLadder: config.routeLadder,
      recheck: extra.recheck,
      brief: memory.brief,
      mistakes: memory.mistakes,
      related,
      memoryWarnings: memory.warnings,
      ...(expected ? { expected } : {}),
    });
    if (extra.second) {
      const named = readStoryFiles(phaseDir).find((item) => item.id === story.id)?.meta.second_review;
      recordDecision(story, { kind: "note", text: `Second review · ${named || extra.second.profile} started ${story.id}`, by: "second-review", why: "the second Review runs under its own profile" });
    } else {
      recordDecision(story, { kind: "note", text: `${STEP_LABELS[step]} started ${story.id}`, by: "policy", why: "the step began" });
    }
    return agentId;
  } catch (error) {
    ctx.started.delete(key);
    throw error;
  }
}

// Creates (or reuses) the story's worktree workspace and starts its first step: Diagnose on the diagnose track, else Plan.
export async function startStory(ctx: LoopContext, loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, story: StoryFile) {
  const base = story.meta.base || (await baseBranch(init));
  const branch =
    story.meta.branch ||
    (await uniqueBranch(init.root, branchName({ initials: await ctx.readInitials(), title: story.meta.title || story.id })));
  const title = `${MARK} ${story.id} — ${story.meta.title || story.id}`.slice(0, 60);

  let workspaceId = story.meta.workspace || "";
  let worktree = story.meta.worktree || "";
  const reusable = workspaceId ? await loopHost.refreshStoryWorkspace(workspaceId) : null;
  if (!reusable || !worktree || !existsSync(worktree)) {
    // Saved first: if Paseo makes the branch and then fails, the retry reuses it instead of adding -2.
    if (!story.meta.branch) writeFrontmatter(story.path, { branch });
    const projects = await loopHost.listProjects();
    const project = projects.find((item) => resolve(item.projectRootPath) === init.root);
    const created = await loopHost.createStoryWorkspace({
      title,
      repoRoot: init.root,
      ...(project ? { projectId: project.projectId } : {}),
      baseBranch: base,
      branchName: branch,
      worktreeSlug: slugOf(`${init.slug}-${story.id}`),
    });
    workspaceId = created.id;
    worktree = created.directory;
  }
  await excludeHarness(init.root);
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  writeFrontmatter(story.path, { branch, base, workspace: workspaceId, worktree });
  const fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
  if (!existsSync(stateFile(worktree))) writeFileSync(stateFile(worktree), seedState(storyContext(init, phaseDir, fresh)), "utf8");
  const { step, phase, blocked } = beginStory(worktree, ctx.readTree?.(init.root), fresh.meta.track === "diagnose" ? "bug" : "story"); // recheck the limit here: the gate in advance ran against the repo root
  if (blocked) {
    block(fresh, blocked, "guardrail", "step");
    return null;
  }
  const limit = await limitFor(ctx, loopHost, config, step, worktree, init.root, init.slug);
  if (limit) {
    writeFrontmatter(story.path, { paused_until: limit.until.toISOString(), paused_for: limit.provider });
    recordDecision(story, { kind: "note", text: `Loop paused ${story.id} (usage limit)`, by: "policy", why: "the usage limit stopped the step before it started" });
    return null;
  }
  recordDecision(story, { kind: "note", text: `Loop started ${story.id}`, by: "policy", why: "the story's first step began" });
  return startStep(ctx, loopHost, config, init, phaseDir, fresh, step, 1, { phase: phase?.id });
}


export async function advance(ctx: LoopContext, loopHost: LoopHost, config: LoopConfig, init: Initiative, owned?: Set<string>) {
  const startedNow: { story: string; agentId: string }[] = [];
  if (initiativeLoopState(init.dir) !== "on") return { started: startedNow, reason: "the loop is off" };
  const { phaseDir, reason, done } = activePhase(init);
  if (done) {
    writeFrontmatter(join(init.dir, "initiative.md"), { loop: "done" });
    return { started: startedNow, reason };
  }
  if (!phaseDir) return { started: startedNow, reason };
  if (inHoldWindow(config.holdFrom, config.holdUntil, new Date())) {
    return { started: startedNow, reason: `holding new stories from ${config.holdFrom}:00 to ${config.holdUntil}:00` };
  }
  if (phaseHeld(phaseDir)) {
    return { started: startedNow, reason: `${phaseLabel(phaseMeta(phaseDir).phase ?? "")} is held` };
  }
  const stories = readStoryFiles(phaseDir);
  // Every story has merged but the phase isn't accepted yet: check it against its goal.
  if (stories.length > 0 && stories.every(isMerged)) {
    return { started: startedNow, reason: await runAcceptance(ctx, loopHost, config, init, phaseDir) };
  }
  // A step stopped by the plan's usage limit in its reply says the next one would stop too. A pause
  // from live usage names its provider, and the gate below holds only stories on that provider.
  if (stories.some((story) => !story.meta.paused_for && Date.parse(story.meta.paused_until ?? "") > Date.now())) {
    return { started: startedNow, reason: "paused until the usage limit resets" };
  }
  // Adopted stories belong to the factory tick: they neither start nor take a parallel slot.
  const mine = owned ?? (await adoptedSet(ctx, init));
  const ours = stories.filter((story) => !mine.has(storyKey(story.path)));
  // A story blocked on a permission request still has its session open, so it keeps its slot.
  const inFlight = ours.filter(
    (story) => ACTIVE.has(story.meta.status ?? "") || story.meta.waiting_on === PERMISSION,
  ).length;
  const ready = readyStories(init, phaseDir, mine);
  let paused = "";
  for (const story of ready.slice(0, Math.max(0, config.parallel - inFlight))) {
    // Its first step's provider is at its plan limit: starting it would only hit the wall.
    // No worktree yet: the repo's pipeline file is the one this story will branch off with.
    const limit = await limitFor(ctx, loopHost, config, story.meta.track === "diagnose" ? "diagnose" : "plan", init.root, null, init.slug);
    if (limit) {
      paused = `paused for the ${providerName(limit.provider)} limit until ${clockTime(limit.until)}`;
      continue;
    }
    try {
      const agentId = await startStory(ctx, loopHost, config, init, phaseDir, story);
      if (agentId) startedNow.push({ story: story.id, agentId });
      else {
        const held = readStoryFiles(phaseDir).find((item) => item.id === story.id);
        const until = Date.parse(held?.meta.paused_until ?? "");
        if (held?.meta.paused_for && until > Date.now()) {
          paused = `paused for the ${providerName(held.meta.paused_for)} limit until ${clockTime(new Date(until))}`;
        }
      }
    } catch (error) {
      block(story, `Could not start: ${error instanceof Error ? error.message : String(error)}`, causeOf({ error }), "start");
    }
  }
  const running = inFlight + startedNow.length;
  if (paused && !startedNow.length) return { started: startedNow, reason: paused };
  const label = phaseLabel(phaseMeta(phaseDir).phase ?? "");
  return {
    started: startedNow,
    reason: running > 0 ? `${label}: ${running} ${running === 1 ? "story" : "stories"} in flight` : `${label}: nothing ready (blocked or waiting on dependencies)`,
  };
}
