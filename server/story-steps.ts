import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentCreateConfig } from "../shared/agent-runner";
import { materializeProfile, modelFamily, pickProfile } from "../shared/agent-profiles";
import type { TreePhase } from "../shared/loop-tree";
import { DEFAULT_PHASES, STEP_PHASES, pipelineSettings, reviewRoundSkills, stepSkills, type Phase, type ReviewMode, type SkillSource } from "../shared/pipeline";
import { withShapeSkills } from "../shared/story-shape";
import {
  STEP_LABELS,
  formatSkills,
  readMarker,
  readSection,
  seedState,
  stepPrompt,
  writeMarker,
  type Cycle,
  type ExpectedResult,
  type LoopStep,
  type StoryContext,
} from "../shared/story-method";
import { loadExplicitPhaseConfig, profilesFromConfigGet, withProductPlanReviewStepConfig, type RunnerProfiles } from "./agent-runner";
import {
  claudeOnlyStepConfig,
  isOrchestratorRepo,
  loopRepoRoot,
  orchestratorStepConfig,
  usesProductPlanReviewDefaults,
} from "./factory/manager";
import { WISCODES_QUICKPRESS_MISSION } from "./mission-hooks";
import { briefTag, installBrief } from "./brief-install";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { applyRouteTrial, defaultRouteLadder, parseRouteRecord, providerOf, type RouteRecord } from "./model-routing";
import { engineeringPrinciples, prepareRules } from "./kit-rules";
import { withMcpScope } from "./mcp-scope";
import { missingPaths, planPaths } from "./plan-paths";
import { repoPipelineConfig, repoReviewMode, repoSecondReview } from "./repo-pipeline";
import { readMemory, globToRegExp } from "./memory";
import { changedPaths, plannedSecondReviewPaths, secondReviewPaths } from "./second-review";
import { readTuning, type Tuning } from "./tuning";
import { installSkills, skillPaths } from "./skill-sources";
import { featureMapFailure, prepareFeatureMap } from "./feature-map";
import { prepareStepRuntime } from "./runtime-evidence";
import { prepareTestingSkill } from "./testing-skill";

// Marks loop workspaces and sessions, like 📐 marks architecture sessions.
export const MARK = "🔁";

// Ends the prompt of a fresh session that replaces one that died mid-step.
export const RESTART_LINE = "Resume from `.harness/state.md`. An earlier session for this step stopped before it finished.";

export const STATUS_FOR: Record<LoopStep, string> = {
  plan: "planning",
  diagnose: "planning",
  implement: "implementing",
  review: "reviewing",
  verify: "reviewing",
  pr: "reviewing",
  fix: "pr-open",
};

// The follow-up sent to a stalled step session.
export function nudgePrompt(why: string) {
  return `${why}\n\nCarry on with this step from \`.harness/state.md\`. When it is finished, write the step's marker under ## Status as your first prompt says.`;
}

// The stuck evidence a step carries in its frontmatter; a new step or a reopen starts it clean.
export const STUCK_CLEAR = {
  idle_turns: null,
  fail_tests: null,
  fail_runs: null,
  ceremony_turns: null,
  fail_edits: null,
  stuck_nudged: null,
  stuck_ack: null,
  stuck_signal: null,
  mid_turn: null,
  mid_fingerprint: null,
  mid_changed: null,
  mid_nudged: null,
  waiting_subagent_since: null,
};

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const stateFile = (worktree: string) => join(worktree, ".harness", "state.md");

// The Review mode the repo's tuning gives the areas the branch's changed paths touch, or null to leave it to the repo pipeline.
function tunedReviewMode(root: string, worktree: string, base: string, overrides: Tuning["overrides"]): ReviewMode | null {
  const modes = Object.entries(overrides).filter(([key]) => key.startsWith("reviewMode."));
  if (modes.length === 0) return null;
  let paths: string[];
  try {
    paths = changedPaths(worktree, base);
  } catch {
    return null;
  }
  const touched = readMemory(root).areas.filter((a) => a.globs.some((g) => paths.some((p) => globToRegExp(g).test(p))));
  const tuned = touched.map((a) => overrides[`reviewMode.${a.slug}`]);
  if (tuned.includes("full")) return "full";
  return touched.length > 0 && tuned.every((mode) => mode === "light") ? "light" : null;
}

// The drawer's phases with the repo's `.orchestrator/pipeline.json` applied, as its stories run them.
export function repoPhases(phases: Phase[], worktree: string | null) {
  return repoPipelineConfig(pipelineSettings.schema.parse({ phases }), worktree).phases;
}

// The `## Plan` paths that Implement, Review or Fix CI can't find on disk. The Plan step writes them,
// so it isn't checked.
export function planMissing(step: LoopStep, state: string, worktree: string) {
  if (step !== "implement" && step !== "review" && step !== "fix") return [];
  return missingPaths(planPaths(readSection(state, "Plan")), worktree);
}

// Whether the branch touches the repo's `secondReview.paths`. A branch with no commits yet (a round-1 Implement) is
// judged by the paths the Plan names.
export function highRiskTouched(worktree: string, base: string, state: string) {
  let changed: string[] = [];
  try {
    changed = changedPaths(worktree, base);
  } catch {
    // No git answer: fall back to the Plan's paths below.
  }
  if (changed.length > 0) return secondReviewPaths(worktree, base).length > 0;
  return plannedSecondReviewPaths(worktree, planPaths(readSection(state, "Plan")).map((p) => p.path)).length > 0;
}

export type LaunchInput = {
  api: RunnerProfiles;
  storyFile: string;
  worktree: string;
  ctx: StoryContext;
  // The behaviour step: it owns the marker, brief, prompt and testing skill.
  step: LoopStep;
  // A saved tree's phase running as `step`: its id, label, extras and profile replace the drawer phase's.
  phase?: TreePhase | null;
  round: number;
  // What the agent is started with, and what the caller finds it by.
  labels: Record<string, string>;
  readPipeline: () => Promise<{ phases: Phase[]; sources: SkillSource[] }>;
  readAgentConfig: () => Promise<AgentCreateConfig>;
  // Starts the agent where the caller wants it (the loop's workspace, a slice's seat).
  create: (spec: { title: string; config: AgentCreateConfig; prompt: string; labels: Record<string, string> }) => Promise<{ id: string }>;
  failing?: string;
  verifyFailed?: boolean;
  cycle?: Cycle;
  cycles?: Cycle[];
  // Implement after the advisor: the prompt starts by pointing at `## Advisor`.
  advised?: boolean;
  // A supervised restart of a step whose session died; it keeps the story's retry count.
  attempt?: number;
  // The line a restarted prompt ends with; RESTART_LINE unless the caller says why it restarted.
  resumeLine?: string;
  // The host's ordered profile ids or names, cheapest first, for model-routing trials; unset means the default ladder, empty turns them off.
  routeLadder?: string[];
  // With a ladder: an explicit phase profile is the step's default rung that routing may trial from, not a pin. The loop leaves it unset.
  routeOverPhase?: boolean;
  // Review only: the second Review, by this profile (id or name), over these high-risk paths.
  second?: { profile: string; paths: string[] };
  // With `second`: a recheck of a PR head (its sha). The story keeps its status and step; only `second_review_recheck` is written.
  recheck?: string;
  // Review only: override repo reviewMode when set (e.g. light review after QA verified the head).
  reviewMode?: ReviewMode;
  // The memory brief lines for this step (plan, implement, review, fix) and the warnings the memory pass raised.
  brief?: string[];
  // The Known mistakes lines for the Plan prompt (`## Known mistakes`, after the brief).
  mistakes?: string[];
  // The previous related story lines for the Plan prompt (`## Previous related story`, after Known mistakes).
  related?: string[];
  memoryWarnings?: string[];
  // Implement, review and fix: the story's expected numbers and actuals so far, shown as `## Expected result`.
  expected?: ExpectedResult;
  // Where `.harness/memory/tuning.json` and area notes live when different from `loopRepoRoot(worktree, labels["loop-repo"])`.
  tuningRoot?: string;
  // The clock for `step_started_at`; tests inject one.
  now?: () => Date;
};

// Starts one story step in a worktree: marks it running, installs the brief and skills, builds the
// prompt, starts the agent and writes the step onto the story. Returns the agent's id.
export async function launchStep(input: LaunchInput): Promise<string> {
  const { api, storyFile, worktree, ctx, step, round, labels, phase } = input;
  const state = readText(stateFile(worktree)) || seedState(ctx);
  // A restart of a step that already wrote its done marker keeps it: the work is proven, and the supervisor reads the
  // marker to move on instead of having the new session redo it.
  const keepDone = Boolean(input.attempt) && readMarker(state).marker === `${step}-done`;
  if (!keepDone) writeFileSync(stateFile(worktree), writeMarker(state, `${step}-running`), "utf8");
  const name = phase?.label ?? STEP_LABELS[step];
  const base = input.cycle ? `${name} ${input.cycle.number}` : name;
  const label = round > 1 ? `${base} r${round}` : base;
  // A missing wrapper costs the agent its short test output, not the step.
  await installBrief(worktree, briefTag(step, round, input.cycle?.number)).catch((error) =>
    console.warn("orchestrator: install brief", ctx.id, error),
  );
  // Skills help a step but never gate it: a failed read or copy becomes a warning on the story.
  const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const warnings: string[] = [...(input.memoryWarnings ?? [])];
  const piped = await input.readPipeline().catch((error) => {
    warnings.push(`pipeline: ${reason(error)}`);
    return { phases: DEFAULT_PHASES, sources: [] };
  });
  const { sources } = piped;
  const phases = repoPhases(piped.phases, worktree);
  // A repo or host pipeline can give each story phase its own profile; default Cursor/repo overrides apply only when no explicit phase profile resolves.
  const phaseId = STEP_PHASES[step];
  const fallback = await input.readAgentConfig();
  const isWiscodesQuickpress = labels["factory-mission"] === WISCODES_QUICKPRESS_MISSION;
  const explicitConfig = isWiscodesQuickpress
    ? null
    : await loadExplicitPhaseConfig(api, phase ? phase.profile : phases.find((p) => p.id === phaseId)?.profile);
  let agentConfig = explicitConfig ?? fallback;
  const secondProfile = input.second
    ? pickProfile(profilesFromConfigGet(await api.config.get()), input.second.profile)
    : null;
  if (input.second && !secondProfile) throw new Error(`second review profile ${input.second.profile} isn't set up on this host`);
  if (!explicitConfig) {
    const repoRoot = loopRepoRoot(worktree, labels["loop-repo"]);
    const productDefaults =
      repoRoot && usesProductPlanReviewDefaults(repoRoot) && labels["factory-mission"] !== WISCODES_QUICKPRESS_MISSION;
    if (productDefaults) {
      try {
        agentConfig = withProductPlanReviewStepConfig(
          true,
          step,
          profilesFromConfigGet(await api.config.get()),
          agentConfig,
        );
      } catch (error) {
        console.warn("orchestrator: product plan/review defaults", ctx.id, error);
      }
    }
    if (repoRoot && isOrchestratorRepo(repoRoot)) {
      try {
        agentConfig = await orchestratorStepConfig(step, repoRoot, api, agentConfig);
      } catch (error) {
        console.warn("orchestrator: loop step models", ctx.id, error);
      }
    }
  }
  // A repo's tuned `profile.<step>` replaces the config above when the host has that profile; an unknown id only warns.
  // A holdout story reads no tuning (the tuner's control group) and says so in its labels.
  const arm = frontmatter(readText(storyFile)).memory_arm;
  const tuningRoot = input.tuningRoot ?? loopRepoRoot(worktree, labels["loop-repo"]);
  const tuning = readTuning(tuningRoot, arm);
  warnings.push(...tuning.warnings);
  const tunedId = tuning.overrides[`profile.${step}`];
  if (typeof tunedId === "string") {
    const tuned = pickProfile(profilesFromConfigGet(await api.config.get()), tunedId);
    if (tuned) agentConfig = materializeProfile(tuned);
    else warnings.push(`tuning profile.${step} ignored: profile ${tunedId} isn't set up on this host`);
  }
  // `profileHighRisk.<step>` replaces it too, but only when the branch touches the repo's secondReview paths.
  const highId = tuning.overrides[`profileHighRisk.${step}`];
  let highRisk = false;
  if (typeof highId === "string" && !secondProfile && highRiskTouched(worktree, ctx.base, state)) {
    const strong = pickProfile(profilesFromConfigGet(await api.config.get()), highId);
    if (strong) {
      agentConfig = materializeProfile(strong);
      highRisk = true;
    } else warnings.push(`tuning profileHighRisk.${step} ignored: profile ${highId} isn't set up on this host`);
  }
  // An initiative with `models: claude` runs on Claude only, whatever the pipeline or the repo would pick.
  const claudeOnly = claudeOnlyStepConfig(step, labels["loop-repo"], labels["loop-initiative"]);
  agentConfig = claudeOnly ?? agentConfig;
  // Model routing: a story in a trial bucket runs this step on the ladder's neighbouring profile, within Claude for a
  // Claude-only initiative. Not when an explicit phase profile (unless routeOverPhase), the second Review, a high-risk profile or the memory holdout decides.
  let routeFresh: RouteRecord | null = null;
  const routing = (step === "plan" || step === "implement" || step === "review" || step === "fix") && (!explicitConfig || input.routeOverPhase) && !secondProfile && !highRisk && input.routeLadder?.length !== 0;
  const profiles = routing ? profilesFromConfigGet(await api.config.get()) : [];
  const routeLadder = input.routeLadder ?? defaultRouteLadder(profiles);
  if (routing && routeLadder.length) {
    const key = `${labels["loop-initiative"] ?? ""}/${ctx.id}`;
    const secondId = repoSecondReview(worktree)?.profile;
    const secondOne = secondId ? pickProfile(profiles, secondId) : null;
    const trial = arm === "holdout"
      ? null
      : applyRouteTrial({
          key,
          step,
          current: agentConfig,
          ladder: routeLadder,
          profiles,
          existing: parseRouteRecord(frontmatter(readText(storyFile)).route_trial),
          excludeFamily: secondOne ? modelFamily(materializeProfile(secondOne)) : undefined,
        });
    if (trial && !(claudeOnly && providerOf(trial.config) !== "claude")) {
      agentConfig = trial.config;
      if (trial.fresh) routeFresh = trial.record;
    }
  }
  // The second Review runs on its own profile, whatever the product, orchestrator or Claude-only rules picked.
  if (secondProfile) agentConfig = materializeProfile(secondProfile);
  // Lean Review r2 on wiscodes-quickpress: step down delta re-review from Neon to Helium (keeps Neon for Review r1).
  if (isWiscodesQuickpress && step === "review" && round >= 2 && !secondProfile && agentConfig.provider === "antigravity/gemini-4-neon") {
    agentConfig = { ...agentConfig, provider: "antigravity/gemini-helium" };
  }
  // A repo's light Review drops the full-diff review skills after round 1 (shared/pipeline.ts reviewRoundSkills).
  // Without an explicit mode, the areas the change touches decide when the repo tuned them: any `full` wins, all `light` is light.
  const reviewMode = step === "review" ? (input.reviewMode ?? tunedReviewMode(tuningRoot, worktree, ctx.base, tuning.overrides) ?? repoReviewMode(worktree)) : "full";
  const review = { mode: reviewMode, round };
  const drawerExtras = phase ? (step === "review" ? reviewRoundSkills(phase.extras, review.mode, review.round) : phase.extras) : stepSkills(step, phases, review);
  const extras = withShapeSkills(drawerExtras, frontmatter(readText(storyFile)), step);
  warnings.push(...(await installSkills(worktree, extras, sources).catch((error) => [`skills: ${reason(error)}`])));
  for (const warning of warnings) console.warn("orchestrator: skills", ctx.id, warning);
  const skills = await skillPaths(worktree, extras, sources);
  // Implement and Review only: the testing guidelines (the repo's own, the built-in, or none).
  const testing = await prepareTestingSkill(worktree, step).catch((error) => ({
    path: undefined,
    warning: `testing skill: ${reason(error)}`,
  }));
  if (testing.warning) {
    warnings.push(testing.warning);
    console.warn("orchestrator: skills", ctx.id, testing.warning);
  }
  // UI stories only: Implement is told to run the app, Review gets the runtime evidence verdict.
  const runtime = await prepareStepRuntime(worktree, step, { base: ctx.base, state, cycle: input.cycle }).catch((error) => {
    warnings.push(`runtime evidence: ${reason(error)}`);
    console.warn("orchestrator: runtime evidence", ctx.id, reason(error));
    return {};
  });
  // Stories with Feature cards: Implement is told where the map is, Review gets the feature map verdict.
  const featureMap = await prepareFeatureMap(worktree, step, { base: ctx.base, state }).catch((error) => {
    warnings.push(`feature map: ${reason(error)}`);
    console.warn("orchestrator: feature map", ctx.id, reason(error));
    return featureMapFailure(step, error);
  });
  // The kit rules the repo lists in `.orchestrator/pipeline.json`, copied in for every step of the story.
  const rules = await prepareRules(worktree).catch((error) => ({ written: [], warnings: [`rules: ${reason(error)}`] }));
  for (const warning of rules.warnings) {
    warnings.push(warning);
    console.warn("orchestrator: rules", ctx.id, warning);
  }
  const prompt = stepPrompt(step, ctx, {
    round,
    failing: input.failing,
    ...(input.verifyFailed ? { verifyFailed: true } : {}),
    cycle: input.cycle,
    cycles: input.cycles,
    ...(input.advised ? { advised: true } : {}),
    plan: readSection(state, "Plan"),
    ...(input.brief?.length ? { brief: input.brief } : {}),
    ...(input.mistakes?.length ? { mistakes: input.mistakes } : {}),
    ...(input.related?.length ? { related: input.related } : {}),
    ...(input.expected ? { expected: input.expected } : {}),
    missing: planMissing(step, state, worktree),
    skills,
    testingSkill: testing.path,
    principles: engineeringPrinciples(),
    ...runtime,
    ...featureMap,
    ...(reviewMode === "light" ? { light: true } : {}),
    ...(input.second ? { second: { paths: input.second.paths } } : {}),
  });
  const quickpressNote = isWiscodesQuickpress
    ? step === "plan"
      ? "\n\nGroup the plan into 2–3 cohesive Implement cycles (instead of 5–6 small ones) to avoid extra cold-start overhead per seat."
      : step === "implement"
        ? "\n\nOn the final cycle (when no unticked cycles remain), run `node .harness/skills/run-the-app/scripts/run-the-app.mjs` (booting `yarn epic:preview` if needed) and commit before setting `implement-done`, so the Build Gate passes without spawning an extra Implement seat. If `http://localhost:8888` cannot be reached after retrying, do **not** set `implement-blocked`: run offline Jest/PHP/typecheck/lint/build, commit the Playwright spec, and write `implement-done` noting live `:8888` E2E is deferred to QA.\nQuickPress pre-review check: avoid HTML double-escaping, keep TS/PHP schema parity, and use `mb_strlen` instead of `strlen` for UTF-8 length checks."
        : ""
    : "";
  // Plan only: a repo that tuned `implementCycles` caps how many Implement cycles the plan may list.
  const cycleCap = step === "plan" && typeof tuning.overrides.implementCycles === "number" ? `\n\nPlan at most ${tuning.overrides.implementCycles} Implement cycles.` : "";
  const fullPrompt = `${prompt}${quickpressNote}${cycleCap}`;
  // Story steps work from the story file and the worktree; none of them needs an MCP server.
  const agent = await withMcpScope(worktree, "none", () =>
    input.create({
      title: secondProfile ? `${MARK} ${ctx.id} · Second review · ${secondProfile.name} — ${ctx.title}`.slice(0, 60) : `${MARK} ${ctx.id} · ${label} — ${ctx.title}`.slice(0, 60),
      config: agentConfig,
      prompt: input.attempt ? `${fullPrompt}\n\n${input.resumeLine ?? RESTART_LINE}` : fullPrompt,
      // The brief's line count rides to telemetry; added here only, so the started-key and the existing-agent check stay as they were.
      labels: { ...labels, ...(arm === "holdout" ? { "loop-arm": "holdout" } : {}), ...(input.brief?.length ? { "loop-brief": String(input.brief.length) } : {}) },
    }),
  );
  if (input.recheck) {
    writeFrontmatter(storyFile, { second_review_recheck: agent.id, second_review_profile: secondProfile?.name ?? null });
    return agent.id;
  }
  writeFrontmatter(storyFile, {
    status: STATUS_FOR[step],
    ...(step === "fix"
      ? {}
      : { step: phase?.id ?? step, round, step_started_at: (input.now?.() ?? new Date()).toISOString(), cycle: input.cycle?.number ?? null, cycles: input.cycles ? "subagents" : null }),
    agent: agent.id,
    ...(routeFresh ? { route_trial: JSON.stringify(routeFresh) } : {}),
    ...(step === "review" ? (secondProfile ? { second_review: secondProfile.name } : { review_model: agentConfig.provider }) : {}),
    blocked_reason: null,
    blocked_from: null,
    blocked_at: null,
    limit_recovered: null,
    block_kind: null,
    block_cause: null,
    stalled: null,
    paused_until: null,
    paused_for: null,
    waiting_on: null,
    ...(input.attempt ? {} : { cause_tally: null, backoff_until: null, stalled_cause: null }),
    ...STUCK_CLEAR,
    // A restart of an Implement round after a failed test run lists the same checks again.
    ...(step === "implement" ? { failing: input.failing ? JSON.stringify(input.failing) : null } : {}),
    skill_warnings: warnings.join(" · ") || null,
    // The first prompt's skills line, so a resumed agent gets the same one.
    step_skills: formatSkills(skills) || null,
  });
  return agent.id;
}
