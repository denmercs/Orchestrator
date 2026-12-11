import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { sliceStory } from "./factory-slice-story";
import { namedStories, storyKey, writeSliceState } from "./factory-layout";
import { promisify } from "node:util";
import { appendActivity } from "./activity-log";
import { APPROVE_MESSAGE } from "./gate-actions";
import type { AgentCreateConfig } from "../shared/agent-runner";
import { LOOP_AGENT_KIND, type LoopConfig } from "../shared/initiative-loop";
import { branchName } from "../shared/naming";
import { phaseLabel } from "../shared/orchestration";
import { budgetMoney } from "../shared/stats-strip";
import { storyCost, type TelemetryRow } from "./context-telemetry";
import { DEFAULT_PHASES, STEP_PHASES, stepSkills, type Phase, type SkillSource } from "../shared/pipeline";
import { loadPhaseConfig, profilesFromConfigGet, withProductPlanReviewStepConfig, type RunnerProfiles } from "./agent-runner";
import {
  claudeOnlyStepConfig,
  isOrchestratorRepo,
  loopRepoRoot,
  orchestratorStepConfig,
  usesProductPlanReviewDefaults,
} from "./factory-manager";
import { repoAutoMerge, repoMaxFixes, repoReviewMode } from "./repo-pipeline";
import type { ToolItem } from "../shared/exploration";
import { codeEditedAfter, midTurnCheck, runEdits, toolRunningSince, type StuckSignal, type TimelineEntry } from "../shared/stuck";
import { appendOutcome, type OutcomeEvent } from "../shared/story-outcome";
import {
  PHASES_DIR,
  PHASE_FILE,
  dirsIn,
  excludeHarness,
  frontmatter,
  initiativeLoopState,
  initiativeTitle,
  initiativesDir,
  readStoryFiles,
  refreshInitiativeIndex,
  writeFrontmatter,
  slugOf,
} from "./harness-layout";
import { ciAction, type CiState } from "./ci-watch";
import { failureReport, mergePr, prForBranch, prStatus, type PrStatus } from "./pr-checks";
import {
  MARKERS,
  STEP_LABELS,
  afterImplement,
  afterReview,
  reviewLimit,
  readFindings,
  roundLimitBlock,
  commitSubject,
  baseBranch as conflictBase,
  conflictBlock,
  conflictFixerPrompt,
  conflictReason,
  finishedCycles,
  implementStart,
  parseSkills,
  readCycles,
  readMarker,
  readSection,
  seedState,
  stepPrompt,
  writeMarker,
  type Cycle,
  type LoopStep,
  type StoryContext,
} from "../shared/story-method";
import { ackOf, carryStuck, turnItems } from "./stuck-carry";
import { MARK, RESTART_LINE, STUCK_CLEAR, launchStep, nudgePrompt, planMissing, repoPhases } from "./story-steps";
import { skillPaths } from "./skill-sources";
import { featureMapFailure, prepareFeatureMap } from "./feature-map";
import { prepareStepRuntime, runtimeFailure } from "./runtime-evidence";
import { prepareTestingSkill } from "./testing-skill";
import { writeCoverageSnapshot } from "./coverage-snapshot";
import { commitStory, failureText, openStoryPr, pushStoryFix, uniqueBranch } from "./story-git";
import { activeBriefRuns, briefRuns, changedFiles, worktreeFingerprint } from "./turn-progress";
import { clockTime, providerName } from "../shared/plan-usage";
import type { LoopHost, LoopSession, LoopPermissionRequested, LoopPermissionResolved, LoopTurnEnded } from "../shared/loop-host";
import { inHoldWindow, limitNotice, planLimitUntil, usageLimitResumeAt } from "./usage-limit";
import { maybeRoundNudge } from "./round-nudge";
import type { ManagerPush, PushTarget } from "./manager-push";
import { beginStory, behaviourStep, edge, fixPhase, labelStep, phaseOf, prPhaseId, snapshotPhase, stepOf, treeOf } from "./story-tree";
import type { LoopTree, PhaseKind, TreePhase } from "../shared/loop-tree";
import { ROUND_NUDGE_AT, roundNudgeDetail, roundNudgeLine, roundNudgeDue } from "../shared/round-nudge";

// How long a parent may sit waiting on a subagent before the tick counts it as stalled: a subagent that
// died never wakes its parent.
const SUBAGENT_WAIT_MS = 30 * 60_000;

// The initiative loop, driven by Paseo events rather than a long-running process:
//   Start            marks the initiative loop: on and starts every ready story of its active phase.
//   agent.turn_ended reads the step's marker in the story worktree's .harness/state.md and starts the
//                    next step in a fresh agent: Plan → Implement (one agent per cycle, committed by the
//                    plugin) → Review → the plugin pushes and opens the PR itself.
//   the 30-second tick watches each open PR: a failing check starts a Fix CI agent, a merge marks the
//                    story merged, archives its workspace and starts the next ready story.
//   supervision      keeps a step moving without an agent watching it. A failed turn, or a turn that
//                    ends without the step's marker, marks the story `stalled` and the tick nudges that
//                    session; a session that is gone, closed or errored is replaced by a fresh one. After
//                    maxRetries the story blocks, and resumes if the step's marker arrives late. A story
//                    whose worktree is gone goes to its branch's PR.
//                    A failed turn that hit the plan's usage limit isn't a retry: the story is paused until
//                    the reset time in the message (an hour on if it names none), then nudged.
//                    Each tick also reads live plan usage from Paseo. While a step's provider is at its limit
//                    the loop starts no story on it and pauses a stalled or dead step (paused_until,
//                    paused_for) instead of nudging into the wall; a retry-limit block from around when the
//                    limit hit goes back to a pause, so it resumes after the reset.
//                    A permission request blocks the story until it's answered.
//                    A turn you cancel is left alone.
//                    Stuck evidence is read from each completed turn: no file edits for stuckTurns turns, or the
//                    same test failing 3 brief test runs in a row with no code change between them (a code
//                    edit, not a test and not under .harness/, restarts the streak; a fail-first run, a new
//                    test's first red, doesn't count; tests-only edits between runs still count and are named).
//                    The first time, one nudge names it (no
//                    retry counted); if it still holds on a later turn the story blocks as `stuck`. Progress
//                    resets it; a new step or a reopen starts clean.
//                    The tick also reads a running turn from disk: 3 failing brief logs in a row, or (Implement
//                    only) no change outside .harness/ for 20 minutes. The first time one nudge is steered into
//                    the turn; evidence again after it blocks as `stuck` and interrupts the turn.
//                    A brief run under an hour old isn't idle, a finished one restarts the clock, and a nudge
//                    whose send fails still counts.
//                    Any tool call the timeline shows running isn't idle either; one running over an hour skips
//                    the nudge, which can't land until it returns, and blocks and interrupts at once.
// The story files are the state: the loop writes status, branch, workspace, agent, pr and ci into
// their frontmatter, so it resumes from them after a restart. Paseo owns the worktrees and agents.

type StoryFile = ReturnType<typeof readStoryFiles>[number];

export type { LoopHost } from "../shared/loop-host";
// What a story control returns: an error (null when it worked) and the story's state as the file has it.
export type StoryControlResult = { error: string | null; status: string | null };
type StoryRef = { repo: string; initiative: string; storyId: string };
export type PhaseRef = { repo: string; initiative: string; phase: string };
// `realDependencies` (release only) lists todo stories whose `blocked_by` is a real dependency, left untouched.
export type PhaseControlResult = {
  error: string | null;
  held: boolean;
  realDependencies?: { storyId: string; blockedBy: string }[];
};
type Initiative = { root: string; slug: string; dir: string };

const KIND = LOOP_AGENT_KIND;
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
// Repos with an initiative that has been started, so the tick knows where to look. Each loop gets its
// file from `createInitiativeLoop`, so a test can point it away from the real home folder.
export const initiativeLoopsFile = (home = homedir()) => join(home, ".orchestrator", "initiative-loops.json");
const ACTIVE = new Set(["planning", "awaiting-approval", "implementing", "reviewing", "pr-open"]);
// The statuses whose step session the loop supervises. awaiting-approval waits on you and pr-open
// has its own watcher.
const SUPERVISED = new Set(["planning", "implementing", "reviewing"]);
const SUPERVISED_STEPS = new Set<string>(["plan", "diagnose", "implement", "review"]);
// The markers a supervised step answers with; reconcile acts on each of them.
const STEP_ANSWERS: Record<string, string[]> = {
  plan: [MARKERS.planDone],
  diagnose: [MARKERS.diagnoseDone, MARKERS.diagnoseBlocked],
  implement: [MARKERS.implementDone, MARKERS.implementBlocked],
  review: [MARKERS.reviewDone, MARKERS.reviewFailed],
};
// The markers that mean a step finished its work (the blocked ones are not).
const STEP_DONE: Record<string, string[]> = {
  plan: [MARKERS.planDone],
  diagnose: [MARKERS.diagnoseDone],
  implement: [MARKERS.implementDone],
  review: [MARKERS.reviewDone, MARKERS.reviewFailed],
  pr: [MARKERS.prDone],
};
// How a phase's handler says it ended: pass or fail follow the tree's edge, again restarts the phase on its next cycle.
type Outcome = { kind: "pass"; unfixed?: string[] } | { kind: "fail"; round: number } | { kind: "again" } | { kind: "stay" } | { kind: "block"; reason: string; at?: BlockKind };
const PASS: Outcome = { kind: "pass" };
const STAY: Outcome = { kind: "stay" };
const PERMISSION = "permission";
// How long before the loop first saw a plan limit a retry-limit block can be and still be put down to it.
const LIMIT_GRACE_MS = 30 * 60 * 1000;
const execFileAsync = promisify(execFile);

// Ends a loop agent's prompt when a fresh compact restarts its step in a new session.
export const RESUME_LINE = "Resume from `.harness/state.md`. An earlier session for this step ran out of context.";
export { RESTART_LINE };

// The runner helpers read profiles through the host, not a Paseo handle.
const profilesOf = (host: LoopHost): RunnerProfiles => ({ config: { get: () => host.readRunnerProfiles() } });

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

export function readRegistry(file: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readText(file) || "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function register(file: string, root: string) {
  const repos = readRegistry(file);
  if (repos.includes(root)) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify([...repos, root], null, 2), "utf8");
}

export function initiativeAt(repo: string, slug: string): Initiative {
  const root = resolve(repo);
  if (!SLUG.test(slug)) throw new Error(`${slug} is not an initiative.`);
  const dir = join(initiativesDir(root), slug);
  if (!existsSync(join(dir, "initiative.md"))) throw new Error(`${slug} is not an initiative in ${root}.`);
  return { root, slug, dir };
}

const phaseDirs = (init: Initiative) => dirsIn(join(init.dir, PHASES_DIR)).map((name) => join(init.dir, PHASES_DIR, name));
const phaseMeta = (phaseDir: string) => frontmatter(readText(join(phaseDir, PHASE_FILE)));
// A worktree the loop can still use: the folder is there and is a git checkout. An archived workspace can leave the
// folder behind without its `.git`, and git or gh run there would fail, so it counts as gone.
const isCheckout = (worktree: string | undefined): worktree is string => Boolean(worktree) && existsSync(join(worktree as string, ".git"));

const isMerged = (story: StoryFile) => story.meta.status === "merged";

// The first phase with unmerged work. A phase with no stories stops the loop there: it isn't planned yet.
export function activePhase(init: Initiative): { phaseDir: string | null; reason: string; done: boolean } {
  const dirs = phaseDirs(init);
  if (dirs.length === 0) return { phaseDir: null, reason: "the initiative has no phases yet", done: false };
  for (const phaseDir of dirs) {
    const stories = readStoryFiles(phaseDir);
    const label = phaseLabel(phaseMeta(phaseDir).phase ?? "");
    if (stories.length === 0) {
      return { phaseDir: null, reason: `${label} has no stories yet; plan its architecture first`, done: false };
    }
    if (!stories.every(isMerged)) return { phaseDir, reason: "", done: false };
  }
  return { phaseDir: null, reason: "every phase is merged", done: true };
}

// Whether `hold: true` is set in the phase's phase.md: the loop starts nothing in a held phase.
export function phaseHeld(phaseDir: string) {
  if (phaseMeta(phaseDir).hold?.trim().toLowerCase() === "true") return true;
  // Legacy form: every todo story has `blocked_by`.
  const todo = todoStories(phaseDir);
  return todo.length > 0 && todo.every((story) => Boolean(story.meta.blocked_by));
}

// The one `blocked_by` value that older holds wrote. Release clears only this; any other value is a real dependency.
export const LEGACY_HOLD = "hold";
const todoStories = (phaseDir: string) => readStoryFiles(phaseDir).filter((story) => (story.meta.status || "todo") === "todo");

// The stories `advance` may start now: todo, not held, not blocked, every dependency merged, and not owned
// by the factory. One filter so the loop, the board and the confirms agree on what "ready" means.
// `releasing` also counts a story held by the legacy marker, as it will be once its phase is released.
export function readyStories(init: Initiative, phaseDir: string, owned: Set<string> = new Set(), releasing = false): StoryFile[] {
  const merged = new Set(phaseDirs(init).flatMap((dir) => readStoryFiles(dir).filter(isMerged).map((story) => story.id)));
  return readStoryFiles(phaseDir).filter(
    (story) =>
      !owned.has(storyKey(story.path)) &&
      (story.meta.status || "todo") === "todo" &&
      story.meta.hold?.trim().toLowerCase() !== "true" &&
      (!story.meta.blocked_by || (releasing && story.meta.blocked_by.trim() === LEGACY_HOLD)) &&
      (story.meta.depends_on ?? "").split(",").map((id) => id.trim()).filter(Boolean).every((id) => merged.has(id)),
  );
}

async function git(cwd: string, args: string[]) {
  const { stdout } = await execFileAsync("git", args, { cwd, timeout: 20_000 });
  return stdout.trim();
}

// initiative.md `base:` wins; otherwise the remote's default branch.
async function baseBranch(init: Initiative) {
  const set = frontmatter(readText(join(init.dir, "initiative.md"))).base;
  if (set) return set.startsWith("origin/") ? set : `origin/${set}`;
  return (await git(init.root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "")) || "origin/main";
}

// initiative.md `approve: auto` lets the loop approve each story's plan itself instead of waiting at the plan gate.
function autoApprovesPlans(init: Initiative) {
  return frontmatter(readText(join(init.dir, "initiative.md"))).approve?.toLowerCase() === "auto";
}

function storyContext(init: Initiative, phaseDir: string, story: StoryFile): StoryContext {
  const meta = phaseMeta(phaseDir);
  const architecture = join(phaseDir, "architecture.md");
  return {
    id: story.id,
    title: story.meta.title || story.id,
    body: story.body,
    ticketKey: story.meta.jira || null,
    ticketUrl: story.meta.jira_url || null,
    storyFile: story.path,
    storiesDir: join(phaseDir, "stories"),
    phaseLabel: phaseLabel(meta.phase ?? ""),
    phaseTitle: meta.title ?? "",
    architectureFile: existsSync(architecture) ? architecture : null,
    initiativeTitle: initiativeTitle(init.dir),
    initiativeFile: join(init.dir, "initiative.md"),
    branch: story.meta.branch ?? "",
    base: story.meta.base ?? "origin/main",
  };
}

const stateFile = (worktree: string) => join(worktree, ".harness", "state.md");

// Keeps what happened to a story in its own file (## Outcome and its counters), which outlives the worktree.
function recordOutcome(story: StoryFile, event: OutcomeEvent) {
  const text = readText(story.path);
  const next = appendOutcome(text, event);
  if (next !== text) writeFileSync(story.path, next, "utf8");
}

// `kind` names what blocked it, so the loop can tell its own give-up from the rest and Retry knows what
// to redo: `start` and `pr` and `ci` need no agent, `retry-limit`, `step` and `stuck` do. A permission wait has none.
// `cost-cap` is a story over its cost cap; `cost-cap-left` is the same block after Leave stopped.
export type BlockKind = "start" | "pr" | "ci" | "retry-limit" | "step" | "stuck" | "cost-cap" | "cost-cap-left" | "manager-pause";
// What the cost cap needs: the base cap in dollars and the telemetry rows to total a story's spend from.
export type ReadCost = { cap: () => number | Promise<number>; rows: () => TelemetryRow[] | Promise<TelemetryRow[]> };
// A story's cost cap, from its frontmatter: its own `cost_cap_usd` once Continue has raised it, else the base cap.
export function storyCap(meta: Record<string, string>, base: number) {
  const own = Number(meta.cost_cap_usd);
  return own > 0 ? own : base;
}
// One loop line in the story's initiative activity log (the initiative dir is four levels above the story file).
function logLoop(story: { path: string; id: string }, text: string, who: "loop" | "you" = "loop") {
  const dir = dirname(dirname(dirname(dirname(story.path))));
  appendActivity(dir, { at: new Date().toISOString(), who, text, story: story.id, initiative: basename(dir) });
}
// A permission wait is answered in the session, so it passes `record = false` and stays out of ## Outcome.
function block(story: StoryFile, reason: string, kind?: BlockKind, record = true, signal?: StuckSignal) {
  if (record) recordOutcome(story, { kind: "blocked", reason });
  writeFrontmatter(story.path, {
    status: "blocked",
    blocked_reason: reason,
    blocked_from: story.meta.status ?? "todo",
    block_kind: kind ?? null,
    blocked_at: new Date().toISOString(),
    ...(signal ? { stuck_signal: signal } : {}),
  });
  logLoop(story, `Loop blocked ${story.id}${kind ? ` (${kind})` : ""}`);
}

export function createInitiativeLoop(
  readConfig: () => Promise<LoopConfig>,
  readAgentConfig: (host: LoopHost, step: LoopStep, loop: LoopConfig) => Promise<AgentCreateConfig>,
  // The drawer's phases and skill sources: each step loads its phase's extras.
  readPipeline: () => Promise<{ phases: Phase[]; sources: SkillSource[] }>,
  // The branch prefix (`dm`), or null for none.
  readInitials: () => Promise<string | null> = async () => null,
  // The cost cap: a story at or over it blocks at its turn end. Absent, nothing is capped.
  readCost?: ReadCost,
  // Told when a story blocks on the cost cap, with the agent whose turn hit it (Voice says so).
  onCostCap?: (agentId: string) => void,
  // The stories a factory slice names (as `namedStories` gives them), read from the factory the tick
  // reads. Absent, the initiative's own repo is the factory.
  readAdopted: (init: Initiative) => Set<string> | Promise<Set<string>> = (init) => namedStories(init.root),
  // The repo whose factory a slice agent's labels point into (the harness repo). Absent, slice agents' stories aren't found.
  readFactoryRoot: () => Promise<string | null> = async () => null,
  // Told when a story's review is about to start round 3 (and again each tick until it says it reached someone), with the agent and the line to say. Returns true once delivered.
  onRoundNudge?: (agentId: string, line: string, spend?: string) => boolean | Promise<boolean>,
  // The registry of started repos the tick sweeps. Absent, `~/.orchestrator/initiative-loops.json`; tests pass a temp file.
  registryFile: string = initiativeLoopsFile(),
  // The manager push (server/manager-push.ts): after each tick it tells each repo's factory manager what needs it. Absent, nothing is pushed.
  managerPush?: ManagerPush,
  readTree?: (repo: string) => LoopTree | null | undefined, // The repo's SAVED loop tree; absent, none (the default tree runs live).
) {
  let host: LoopHost | null = null;
  // Providers at their plan limit, from the last read of live plan usage: since when the loop has seen
  // it, and until when it holds. In memory only, so a restart forgets `since` until the next read.
  const limits = new Map<string, { since: number; until: number }>();
  // Each step's provider for one checkout, read once per tick; null when its config can't be read.
  // The key is the step plus the directory the pipeline file was read from, so two repos don't share one.
  const stepProviders = new Map<string, string | null>();
  // Steps started by this process, so a repeated event can't start one twice before its label shows.
  const started = new Set<string>();
  // One loop action at a time: Start, turn ends and the tick all read and write the same story files.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = chain.then(task, task);
    chain = run.catch(() => undefined);
    return run;
  };

  // The body of raiseCapTo, run on the chain by its callers.
  async function raiseCapTo(input: StoryRef, capUsd: number): Promise<{ error: string | null }> {
    const found = locateStory(input);
    const story = found?.story;
    const kind = story?.meta.block_kind;
    if (!found || !story || !readCost || story.meta.status !== "blocked" || (kind !== "cost-cap" && kind !== "cost-cap-left")) {
      return { error: `${input.storyId} isn't blocked on a cost cap.` };
    }
    if (!story.meta.blocked_from) return { error: `${story.id} has no step to go back to.` };
    if (await adopted(found.init, story)) return { error: FACTORY_OWNS(story) };
    const spent = storyCost(await readCost.rows(), { initiative: found.init.slug, story: story.id }) ?? 0;
    if (!(capUsd > spent)) return { error: `${story.id}'s cap must be above its spend of ${spent.toFixed(2)}.` };
    writeFrontmatter(story.path, {
      cost_cap_usd: capUsd,
      status: story.meta.blocked_from,
      blocked_reason: null,
      blocked_from: null,
      blocked_at: null,
      block_kind: null,
      waiting_on: null,
      stalled: null,
      paused_until: null,
      paused_for: null,
      retries: null,
    });
    return { error: null };
  }

  // One owner per story: a story a factory slice names belongs to the factory tick, and the loop never acts on it.
  // A factory that can't be read adopts nothing, so it can't fail a sweep.
  async function adoptedSet(init: Initiative) {
    try {
      return await readAdopted(init);
    } catch (error) {
      console.warn("orchestrator: initiative loop couldn't read the factory", init.slug, error);
      return new Set<string>();
    }
  }
  async function adopted(init: Initiative, story: StoryFile, set?: Set<string>) {
    return (set ?? (await adoptedSet(init))).has(storyKey(story.path));
  }
  const FACTORY_OWNS = (story: StoryFile) => `${story.id} belongs to a factory slice.`;

  // Brings `limits` up to date from Paseo's live plan usage. A daemon that can't answer leaves it as it
  // was, except that a limit whose reset has passed is dropped: nothing can renew it.
  async function refreshLimits(loopHost: LoopHost) {
    stepProviders.clear();
    const { providers } = await loopHost.readPlanUsage();
    if (!providers) {
      for (const [id, limit] of [...limits]) if (limit.until <= Date.now()) limits.delete(id);
      return;
    }
    const now = new Date();
    const limited = new Set<string>();
    for (const usage of providers) {
      const until = planLimitUntil(usage, now);
      if (!until) continue;
      limited.add(usage.providerId);
      const since = limits.get(usage.providerId)?.since ?? now.getTime();
      limits.set(usage.providerId, { since, until: until.getTime() });
    }
    for (const id of [...limits.keys()]) if (!limited.has(id)) limits.delete(id);
  }

  // The provider a step will start on: the pipeline phase's profile (the host phases, then the repo's
  // `.orchestrator/pipeline.json` in `cwd` when that checkout exists), else the runner config `readAgentConfig`
  // returns. The same lookup `startStep` uses, so a Plan set to Cursor isn't gated by a Claude window.
  // Null when the runner config can't be read. A model-qualified provider ("cursor/grok-4.7") counts as its provider.
  // The full agent config a step starts with (the resolution above); null when the runner config can't be read.
  async function stepAgentConfig(
    loopHost: LoopHost,
    config: LoopConfig,
    step: LoopStep,
    cwd: string | null,
    loopRepo: string | null = null,
    slug: string | null = null,
  ) {
    let fallback: AgentCreateConfig;
    try {
      fallback = await readAgentConfig(loopHost, step, config);
    } catch {
      return null;
    }
    const piped = await readPipeline().catch(() => ({ phases: DEFAULT_PHASES, sources: [] }));
    const phases = repoPhases(piped.phases, cwd);
    let agentConfig = await loadPhaseConfig(
      profilesOf(loopHost),
      phases.find((phase) => phase.id === STEP_PHASES[step])?.profile,
      fallback,
    );
    const root = loopRepoRoot(cwd, loopRepo);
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
    return claudeOnlyStepConfig(step, loopRepo ?? root, slug) ?? agentConfig;
  }

  async function stepProviderId(
    loopHost: LoopHost,
    config: LoopConfig,
    step: LoopStep,
    cwd: string | null,
    loopRepo: string | null = null,
    slug: string | null = null,
  ) {
    const agentConfig = await stepAgentConfig(loopHost, config, step, cwd, loopRepo, slug);
    return agentConfig?.provider.split("/")[0] || null;
  }

  // The plan limit the provider a step will start on is at, or null when it isn't (or its config can't be read).
  // `cwd` is the checkout whose pipeline file applies: the repo for a story that has no worktree yet, the
  // worktree once it does. A model-qualified provider ("claude/opus") is gated by its provider's limit.
  async function limitFor(
    loopHost: LoopHost,
    config: LoopConfig,
    step: LoopStep,
    cwd: string | null = null,
    loopRepo: string | null = null,
    slug: string | null = null,
  ) {
    if (!limits.size) return null;
    const key = `${step}\0${cwd ?? ""}\0${loopRepo ?? ""}\0${slug ?? ""}`;
    if (!stepProviders.has(key)) stepProviders.set(key, await stepProviderId(loopHost, config, step, cwd, loopRepo, slug));
    const provider = stepProviders.get(key);
    const limit = provider ? limits.get(provider) : undefined;
    // A limit that has reset no longer gates, even if the usage read hasn't confirmed it yet.
    return provider && limit && limit.until > Date.now() ? { provider, since: limit.since, until: new Date(limit.until) } : null;
  }

  async function loopAgents(loopHost: LoopHost) {
    return (await loopHost.listStepAgents()).filter((agent) => agent.labels?.kind === KIND);
  }

  // A resumed agent's skills line: the first prompt's, saved as `step_skills`. A story started
  // before that field existed looks the paths up again, without copying.
  async function resumeSkills(step: LoopStep, meta: StoryFile["meta"], round: number) {
    if (meta.step_skills) return parseSkills(meta.step_skills);
    const piped = await readPipeline().catch(() => ({ phases: DEFAULT_PHASES, sources: [] }));
    const { sources } = piped;
    const phases = repoPhases(piped.phases, meta.worktree || null);
    const extras = stepSkills(step, phases, { mode: repoReviewMode(meta.worktree || null), round });
    if (!meta.worktree) return extras.map((skill) => ({ name: skill.name }));
    return skillPaths(meta.worktree, extras, sources);
  }

  async function startStep(
    loopHost: LoopHost,
    config: LoopConfig,
    init: Initiative,
    phaseDir: string,
    story: StoryFile,
    step: LoopStep,
    round: number,
    // attempt: a supervised restart of a step whose session died; it keeps the story's retry count.
    // retry: a Retry from the board, labelled with its time so a closed earlier session doesn't match.
    extra: { failing?: string; cycle?: Cycle; cycles?: Cycle[]; attempt?: number; retry?: string; phase?: string } = {},
  ) {
    const { workspace, worktree } = story.meta;
    if (!workspace || !worktree) throw new Error(`${story.id} has no workspace.`);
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
    };
    const key = Object.values(labels).join("|");
    if (started.has(key)) return null;
    const existing = (await loopAgents(loopHost)).some((agent) =>
      Object.entries(labels).every(([name, value]) => agent.labels?.[name] === value),
    );
    if (existing) return null;
    started.add(key);
    try {
      const ctx = storyContext(init, phaseDir, story);
      const agentId = await launchStep({
        api: profilesOf(loopHost),
        storyFile: story.path,
        worktree,
        ctx,
        step,
        phase,
        round,
        labels,
        readPipeline,
        readAgentConfig: () => readAgentConfig(loopHost, step, config),
        create: (spec) => loopHost.startStepAgent(workspace, spec),
        failing: extra.failing,
        cycle: extra.cycle,
        cycles: extra.cycles,
        attempt: extra.attempt,
      });
      logLoop(story, `${STEP_LABELS[step]} started ${story.id}`);
      return agentId;
    } catch (error) {
      started.delete(key);
      throw error;
    }
  }

  // Creates (or reuses) the story's worktree workspace and starts its first step: Diagnose on the diagnose track, else Plan.
  async function startStory(loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, story: StoryFile) {
    const base = story.meta.base || (await baseBranch(init));
    const branch =
      story.meta.branch ||
      (await uniqueBranch(init.root, branchName({ initials: await readInitials(), title: story.meta.title || story.id })));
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
    const { step, phase, blocked } = beginStory(worktree, readTree?.(init.root), fresh.meta.track === "diagnose" ? "bug" : "story"); // recheck the limit here: the gate in advance ran against the repo root
    if (blocked) return block(fresh, blocked, "step"), null;
    const limit = await limitFor(loopHost, config, step, worktree, init.root, init.slug);
    if (limit) {
      writeFrontmatter(story.path, { paused_until: limit.until.toISOString(), paused_for: limit.provider });
      logLoop(story, `Loop paused ${story.id} (usage limit)`);
      return null;
    }
    logLoop(story, `Loop started ${story.id}`);
    return startStep(loopHost, config, init, phaseDir, fresh, step, 1, { phase: phase?.id });
  }

  // The round 3 nudge for a story whose review round is `round`: the line carries its spend against the cap when
  // `readCost` knows it, and `round_nudged` is written only when `onRoundNudge` says the line was delivered.
  async function roundNudge(init: Initiative, story: StoryFile, round: number, agentId: string) {
    if (!onRoundNudge || !roundNudgeDue(story.meta, round)) return;
    const spend = readCost
      ? {
          spent: storyCost(await readCost.rows(), { initiative: init.slug, story: story.id }),
          cap: storyCap(story.meta, await readCost.cap()),
        }
      : undefined;
    await maybeRoundNudge(story.path, round, roundNudgeLine(story.id, story.meta.title, spend), (line) => onRoundNudge(agentId, line, roundNudgeDetail(spend)));
  }

  // Moves an in-flight story to its next step from the marker its current step wrote.
  async function reconcile(loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, given: StoryFile, turnEnded: boolean) {
    const story = resumeLateAnswer(phaseDir, given);
    const { meta } = story;
    if (!meta.worktree || !ACTIVE.has(meta.status ?? "") || meta.status === "pr-open") return;
    const state = readText(stateFile(meta.worktree));
    if (!state) return;
    const tree = treeOf(meta.worktree), phase = phaseOf(tree, meta.step ?? "");
    const step = stepOf(meta.worktree, meta.step) as LoopStep;
    // A round 3 nudge nobody received is still pending: each tick tries again while the review round stays at 3 or more.
    if (["implement", "review"].includes(step) && meta.agent && Number(meta.round) >= ROUND_NUDGE_AT) {
      await roundNudge(init, story, Number(meta.round), meta.agent);
    }
    // The tick can see a marker an agent wrote mid-turn. Wait for its turn to end before committing
    // its work and moving on; the turn-end event does that.
    if (!turnEnded && meta.agent) {
      const status = (await loopHost.refreshSession(meta.agent))?.status;
      if (status === "running" || status === "initializing") return;
    }
    const { marker, detail } = readMarker(state);
    const [round, on] = [Number(meta.round) || 1, initiativeLoopState(init.dir) === "on"];
    const go = (to: TreePhase, nextRound: number, more: { cycle?: Cycle; cycles?: Cycle[] } = {}) =>
      on ? startStep(loopHost, config, init, phaseDir, story, behaviourStep(to.kind) as LoopStep, nextRound, { ...more, phase: to.id }) : null;
    // Round 1 with cycles left: one subagents parent, or (`subagentCycles` off) the next cycle's own agent.
    const nextImplement = (to: TreePhase, from: number) => {
      const start = implementStart(state, from, config.subagentCycles && on);
      return "cycles" in start ? go(to, 1, { cycles: start.cycles }) : go(to, from, { cycle: start.cycle });
    };
    // Pause after this step was asked: stop at its boundary; Resume puts the status back and the next reconcile moves on.
    if (meta.pause_after_step === "true" && step !== "pr" && marker && STEP_DONE[step]?.includes(marker)) {
      block(story, `Paused after ${STEP_LABELS[step]}, as you asked.`, "manager-pause", false);
      writeFrontmatter(story.path, { pause_after_step: null });
      return;
    }
    // One handler per phase kind acts on the marker and says how the phase ended; the tree's edges say where next. fix-ci (the CI watcher's) and custom have none.
    const blocked = (reason: string): Outcome => ({ kind: "block", reason });
    const handlers: Partial<Record<PhaseKind, () => Promise<Outcome>>> = {
      plan: async () => {
        if (marker === MARKERS.planDone) return PASS;
        // `approve: auto` approves a plan once per story, with the Approve button's message; a second ask waits for you.
        const asked = (turnEnded && meta.status === "planning") || meta.status === "awaiting-approval";
        if (on && meta.agent && !meta.auto_approved && autoApprovesPlans(init) && asked) {
          await loopHost.sendToStep(meta.agent, APPROVE_MESSAGE);
          writeFrontmatter(story.path, { status: "planning", auto_approved: "plan" });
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
        const after = afterReview(state, marker, round, reviewLimit(phase?.retries ?? config.reviewRounds, meta.extra_rounds));
        if (after.kind !== "pr") recordOutcome(story, { kind: "review-failed", round, findings: readSection(state, "Review findings").split("\n") });
        if (after.kind === "blocked") return blocked(after.reason);
        if (after.kind === "pr") return { kind: "pass", unfixed: after.unfixed };
        if (on && meta.agent && round + 1 === ROUND_NUDGE_AT) await roundNudge(init, story, round + 1, meta.agent);
        return { kind: "fail", round: round + 1 };
      },
      "open-pr": async () => {
        if (marker !== MARKERS.prDone) return STAY;
        const pr = await prForBranch(meta.worktree as string, meta.branch ?? "");
        if (pr) writeFrontmatter(story.path, { status: "pr-open", pr: pr.number, ci: "pending" });
        else if (turnEnded) return { kind: "block", reason: `Open PR finished but there is no open PR for ${meta.branch}.`, at: "pr" };
        return STAY;
      },
    };
    const outcome = (await handlers[phase?.kind as PhaseKind]?.()) ?? STAY;
    if (outcome.kind === "block") block(story, outcome.reason, outcome.at ?? "step");
    else if (outcome.kind === "again" && phase) await nextImplement(phase, round);
    else if (outcome.kind === "pass" || outcome.kind === "fail") {
      const id = edge(tree, meta.step ?? "", outcome.kind);
      const to = id ? phaseOf(tree, id) : null;
      if (!to) block(story, `Phase ${phase?.label} ended the run without opening a PR`, "step");
      else if (to.kind === "open-pr") { if (on) await openPr(init, phaseDir, story, outcome.kind === "pass" ? outcome.unfixed : undefined); }
      else if (to.kind === "custom") block(story, `Phase ${to.label} is a custom phase; custom phases run from S4`, "step");
      else if (to.kind === "fix-ci") block(story, `Phase ${to.label} runs from the PR's CI, not from a step.`, "step");
      else if (outcome.kind === "pass" && to.kind === "implement") await nextImplement(to, round);
      else await go(to, outcome.kind === "fail" ? outcome.round : round);
    }
    // A step that finished and got the story moving has moved it past any Blocked note an earlier try left in
    // ## Outcome. A step whose own transition blocked the story again has not.
    if (marker && STEP_DONE[step]?.includes(marker)) {
      const current = readStoryFiles(phaseDir).find((item) => item.id === story.id);
      // The pr step moves the story only once it found the PR; until then its Blocked note still stands.
      const moved = step === "pr" ? current?.meta.status === "pr-open" : current?.meta.status !== "blocked";
      if (current && moved) recordOutcome(current, { kind: "resolved", step: STEP_LABELS[step] });
    }
  }

  // The loop gave up on a step whose session was still working: once that step writes its answer,
  // put the story back where it was so reconcile acts on it.
  function resumeLateAnswer(phaseDir: string, story: StoryFile) {
    const { meta } = story;
    if (meta.status !== "blocked" || meta.block_kind !== "retry-limit" || !meta.worktree) return story;
    const marker = readMarker(readText(stateFile(meta.worktree))).marker ?? "";
    if (!STEP_ANSWERS[stepOf(meta.worktree, meta.step)]?.includes(marker)) return story;
    writeFrontmatter(story.path, {
      status: meta.blocked_from ?? null,
      blocked_reason: null,
      blocked_from: null,
      blocked_at: null,
      retries: null,
      stalled: null,
      paused_until: null,
      paused_for: null,
      block_kind: null,
    });
    return readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
  }

  // Review passed: the plugin commits leftovers, pushes and opens the PR. No agent is needed for this.
  async function openPr(init: Initiative, phaseDir: string, story: StoryFile, unfixed: string[] = []) {
    const { meta } = story;
    if (!meta.worktree) return;
    const ctx = storyContext(init, phaseDir, story);
    try {
      const subject = commitSubject(readText(stateFile(meta.worktree)), "Commit remaining changes");
      const pr = await openStoryPr(meta.worktree, { id: story.id, title: ctx.title, jira: false, branch: meta.branch ?? "", base: ctx.base, subject, unfixed });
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
      logLoop(story, `Loop opened PR #${pr.number} for ${story.id}`);
      // The coverage snapshot is a record for Landed and the Story page; failing to write it never blocks the PR.
      try {
        await writeCoverageSnapshot({ initiativeDir: init.dir, storyId: story.id, checkout: meta.worktree, base: ctx.base });
      } catch (error) {
        console.warn(`Could not write the coverage snapshot for ${story.id}: ${failureText(error)}`);
      }
    } catch (error) {
      block(story, `Could not open the PR: ${failureText(error)}`, "pr");
    }
  }

  // A Fix CI agent finished: commit and push its change so CI runs again.
  async function finishFix(story: StoryFile) {
    const { meta } = story;
    if (!meta.worktree || meta.status !== "pr-open") return;
    const state = readText(stateFile(meta.worktree));
    if (readMarker(state).marker !== MARKERS.fixDone) return;
    try {
      await pushStoryFix(meta.worktree, commitSubject(state, "Fix failing CI checks"));
    } catch (error) {
      block(story, `Could not push the CI fix: ${failureText(error)}`, "ci");
    }
  }

  // A story's PR is merged: record the outcome and the merge commit, archive its workspace, refresh the index.
  async function recordMerged(loopHost: LoopHost, init: Initiative, story: StoryFile, pr: PrStatus) {
    recordOutcome(story, { kind: "merged" });
    logLoop(story, `${story.id} merged (PR #${pr.number})`);
    writeFrontmatter(story.path, {
      status: "merged",
      merged_at: pr.mergedAt || new Date().toISOString(),
      ...(pr.mergeCommit ? { merge_commit: pr.mergeCommit } : {}),
      ci: null,
      agent: null,
    });
    if (story.meta.workspace) await loopHost.archiveStoryWorkspace(story.meta.workspace);
    refreshInitiativeIndex(init.dir);
  }

  // An open story PR: record merges and CI, and start a Fix CI agent for a new failure.
  async function watchPr(loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, story: StoryFile) {
    const { meta } = story;
    const cwd = isCheckout(meta.worktree) ? meta.worktree : init.root;
    const pr = await prStatus(cwd, meta.pr || meta.branch || "");
    if (!pr) return;
    // The fix phase's retries win over the repo's `.orchestrator/pipeline.json` maxFixes, which wins over the host setting.
    const fix = fixPhase(treeOf(cwd)), maxFixes = fix?.retries ?? repoMaxFixes(cwd) ?? config.maxFixes;
    // autoMerge is read from the repo's own checkout too, so a story branched before it was turned on still gets it.
    const autoMerge = repoAutoMerge(init.root) || repoAutoMerge(cwd);
    const watch = { fixedSha: meta.fixed_sha ?? null, attempts: Number(meta.fix_attempts) || 0 };
    const action = ciAction(pr, watch, maxFixes, autoMerge);
    if (action.kind === "merged") {
      await recordMerged(loopHost, init, story, pr);
      return;
    }
    if (action.kind === "closed") {
      block(story, `PR #${pr.number} was closed without merging.`, "pr");
      return;
    }
    if (pr.conflicting) {
      block(story, conflictReason(pr.number), "pr");
      writeFrontmatter(story.path, { ci: null });
      return;
    }
    if (meta.ci !== action.ci) writeFrontmatter(story.path, { ci: action.ci });
    if (action.kind === "wait" || initiativeLoopState(init.dir) !== "on") return;
    if (action.kind === "give-up") {
      block(story, action.reason, "ci");
      return;
    }
    if (action.kind === "merge") {
      // The next tick sees the merge and records it, as it does for a merge you make.
      try {
        await mergePr(cwd, pr.number, action.headSha);
        logLoop(story, `Loop auto-merged PR #${pr.number}`);
      } catch (error) {
        // The PR may have merged meanwhile (a button, GitHub's own auto-merge): that is a merge, not a CI block.
        const again = await prStatus(cwd, pr.number);
        if (again?.state === "merged") {
          await recordMerged(loopHost, init, story, again);
          return;
        }
        const why = error instanceof Error ? error.message : String(error);
        block(story, `Auto-merge of PR #${pr.number} failed: ${why}`, "ci");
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
    recordOutcome(story, { kind: "fix", attempt: action.attempt, checks: pr.failing.map((check) => check.name) });
    writeFrontmatter(story.path, { fixed_sha: action.headSha });
    const fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
    await startStep(loopHost, config, init, phaseDir, fresh, "fix", action.attempt, { failing: await failureReport(cwd, pr.failing), phase: fix?.id });
  }

  // Fills free slots in the active phase with ready stories.
  async function advance(loopHost: LoopHost, config: LoopConfig, init: Initiative, owned?: Set<string>) {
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
    // A step stopped by the plan's usage limit in its reply says the next one would stop too. A pause
    // from live usage names its provider, and the gate below holds only stories on that provider.
    if (stories.some((story) => !story.meta.paused_for && Date.parse(story.meta.paused_until ?? "") > Date.now())) {
      return { started: startedNow, reason: "paused until the usage limit resets" };
    }
    // Adopted stories belong to the factory tick: they neither start nor take a parallel slot.
    const mine = owned ?? (await adoptedSet(init));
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
      const limit = await limitFor(loopHost, config, story.meta.track === "diagnose" ? "diagnose" : "plan", init.root, null, init.slug);
      if (limit) {
        paused = `paused for the ${providerName(limit.provider)} limit until ${clockTime(limit.until)}`;
        continue;
      }
      try {
        const agentId = await startStory(loopHost, config, init, phaseDir, story);
        if (agentId) startedNow.push({ story: story.id, agentId });
        else {
          const held = readStoryFiles(phaseDir).find((item) => item.id === story.id);
          const until = Date.parse(held?.meta.paused_until ?? "");
          if (held?.meta.paused_for && until > Date.now()) {
            paused = `paused for the ${providerName(held.meta.paused_for)} limit until ${clockTime(new Date(until))}`;
          }
        }
      } catch (error) {
        block(story, `Could not start: ${error instanceof Error ? error.message : String(error)}`, "start");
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

  const isDeadSession = (session: LoopSession | null) =>
    !session || Boolean(session.archivedAt) || session.status === "closed" || session.status === "error";

  // Asks again before a dead read counts: a second refreshSession, then the host's agent list. Gone only
  // when the second read is dead too and the list doesn't show the agent live. A host that doesn't
  // answer either one (undefined, a throw) says nothing, so that is "not gone" and the next tick asks again.
  async function confirmGone(loopHost: LoopHost, agentId: string) {
    try {
      const again = await loopHost.refreshSession(agentId);
      if (again === undefined || !isDeadSession(again)) return false;
      const listed = (await loopHost.listStepAgents()).find((agent) => agent.id === agentId);
      return !(listed && !listed.archivedAt && ["running", "initializing", "idle"].includes(listed.status ?? ""));
    } catch {
      return false;
    }
  }

  // Keeps an in-flight step moving when its session can't. A session that is gone, closed or errored
  // gets a fresh one; a stalled one (a failed turn, or a turn that ended without the step's marker)
  // gets a nudge. Each counts as a retry; past maxRetries the story blocks for you.
  // What `reopen` does for a located story; false when it was left alone. Runs inside the serial chain.
  async function reopenFound(found: ReturnType<typeof locateStory>): Promise<boolean> {
    const story = found?.story;
    if (!found || story?.meta.status !== "blocked" || !story.meta.blocked_from) return false;
    if (await adopted(found.init, story)) return false;
    const kind = story.meta.block_kind;
    if (kind === "step" && story.meta.step && story.meta.worktree) {
      const state = readText(stateFile(story.meta.worktree));
      if (state) writeFileSync(stateFile(story.meta.worktree), writeMarker(state, `${stepOf(story.meta.worktree, story.meta.step)}-running`), "utf8");
    }
    writeFrontmatter(story.path, {
      status: story.meta.blocked_from,
      blocked_reason: null,
      blocked_from: null,
      blocked_at: null,
      limit_recovered: null,
      block_kind: null,
      waiting_on: null,
      stalled: null,
      paused_until: null,
      paused_for: null,
      retries: null,
      ...STUCK_CLEAR,
      ...(kind === "ci" ? { fix_attempts: null, fixed_sha: null } : {}),
    });
    return true;
  }

  async function supervise(loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, story: StoryFile, owned?: Set<string>) {
    if (await adopted(init, story, owned)) return;
    const { meta } = story;
    const step = stepOf(meta.worktree, meta.step) as LoopStep;
    if (!meta.worktree || !meta.agent || !SUPERVISED.has(meta.status ?? "") || !SUPERVISED_STEPS.has(step)) return;
    if (!isCheckout(meta.worktree)) {
      await worktreeGone(loopHost, config, init, phaseDir, story);
      return;
    }
    const state = readText(stateFile(meta.worktree));
    // Any other marker is the step's own answer, and reconcile acts on it.
    if (readMarker(state).marker !== `${step}-running`) return;
    // Stopped by the plan's usage limit: wait out the reset (and any hold), then nudge without counting a retry.
    const pausedUntil = Date.parse(meta.paused_until ?? "");
    const resuming = !Number.isNaN(pausedUntil);
    if (resuming && (Date.now() < pausedUntil || inHoldWindow(config.holdFrom, config.holdUntil, new Date()))) return;
    const session = await loopHost.refreshSession(meta.agent);
    // The host didn't answer: that says nothing about the session, so try again next tick.
    if (session === undefined) return;
    if (session?.status === "running" && session.activeTurn) {
      await midTurnWatch(loopHost, story, step, session.activeTurn);
      return;
    }
    if (session?.status === "running" || session?.status === "initializing") return;
    const dead = isDeadSession(session);
    // One read isn't proof: the host can answer "no agent" or a stale record for a live one. Count a
    // death only once it is confirmed; otherwise leave the step alone and look again next tick.
    if (dead && !(await confirmGone(loopHost, meta.agent))) return;
    const waitedSince = Date.parse(meta.waiting_subagent_since ?? "");
    const waitedOut = !Number.isNaN(waitedSince) && Date.now() - waitedSince >= SUBAGENT_WAIT_MS;
    if (!dead && !meta.stalled && !resuming && !waitedOut) return;
    // Its provider is at its plan limit (or still is, past an earlier pause): wait out the reset rather
    // than nudge or restart into it. Not a retry.
    const limit = await limitFor(loopHost, config, step, meta.worktree || null, init.root, init.slug);
    if (limit) {
      writeFrontmatter(story.path, { paused_until: limit.until.toISOString(), paused_for: limit.provider, stalled: null });
      logLoop(story, `Loop paused ${story.id} (usage limit)`);
      return;
    }
    const why = dead
      ? session?.lastError
        ? `Its session failed: ${session.lastError}.`
        : "Its session is gone."
      : meta.stalled ||
        (resuming ? "The usage limit has reset." : `It waited on a subagent for over ${SUBAGENT_WAIT_MS / 60_000} minutes.`);
    if (resuming && !dead) {
      writeFrontmatter(story.path, { paused_until: null, paused_for: null, stalled: null });
      logLoop(story, `Loop resumed ${story.id}`);
      await loopHost.sendToStep(meta.agent, nudgePrompt(why));
      return;
    }
    const retries = Number(meta.retries) || 0;
    if (retries >= config.maxRetries) {
      block(story, `${STEP_LABELS[step]}: ${why} Gave up after ${retries} ${retries === 1 ? "retry" : "retries"}.`, "retry-limit");
      return;
    }
    writeFrontmatter(story.path, { retries: retries + 1, stalled: null, paused_until: null, paused_for: null, waiting_subagent_since: null });
    if (!dead) {
      await loopHost.sendToStep(meta.agent, nudgePrompt(why));
      return;
    }
    const fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
    const cycle = meta.cycle ? readCycles(state).find((item) => String(item.number) === meta.cycle) : undefined;
    // A subagent-cycles parent comes back as a parent, with the cycles still open.
    const cycles = meta.cycles === "subagents" ? readCycles(state).filter((item) => !item.done) : undefined;
    await startStep(loopHost, config, init, phaseDir, fresh, step, Number(meta.round) || 1, { cycle, cycles, attempt: retries + 1, phase: meta.step });
  }

  // When each agent's running turn was first seen, for a turn whose start time Paseo didn't report.
  const turnSeen = new Map<string, { turnId: string; at: number }>();

  // Reads a running turn's progress from disk (the brief logs since it started) and the timeline (a tool
  // call still running). The first evidence is one nudge steered into the running turn, so it isn't
  // interrupted; the nudge is shared with the turn-end check (`stuck_nudged`). A send that fails still
  // records the nudge, so the next evidence blocks rather than retrying the nudge every tick.
  async function midTurnWatch(
    loopHost: LoopHost,
    story: StoryFile,
    step: LoopStep,
    turn: { turnId: string; startedAt: string | null },
  ) {
    const { meta } = story;
    if (!meta.worktree || !meta.agent) return;
    // A new turn starts the mid-turn fields over.
    if (meta.mid_turn !== turn.turnId) {
      writeFrontmatter(story.path, { mid_turn: turn.turnId, mid_fingerprint: null, mid_changed: null, mid_nudged: null });
    }
    const carried = meta.mid_turn === turn.turnId;
    let seen = turnSeen.get(meta.agent);
    if (seen?.turnId !== turn.turnId) turnSeen.set(meta.agent, (seen = { turnId: turn.turnId, at: Date.now() }));
    const startedMs = Date.parse(turn.startedAt ?? "");
    const turnStart = Number.isNaN(startedMs) ? seen.at : startedMs;
    // After the nudge, only runs made since it count as evidence again.
    const nudgedMs = carried ? Date.parse(meta.mid_nudged ?? "") : Number.NaN;
    const since = Number.isNaN(nudgedMs) ? turnStart : Math.max(turnStart, nudgedMs);
    const logged = briefRuns(meta.worktree, step, since);
    // Each run carries whether code or tests changed on disk since the run before it (or the window start).
    const files = logged.length > 0 ? changedFiles(meta.worktree) : [];
    const runs = runEdits(logged, files, since);
    const subagents = meta.cycles === "subagents";
    const now = Date.now();
    // Only Implement judges idleness, so only it pays for the git work.
    const idleWatch = step === "implement" && !subagents;
    const fingerprint = idleWatch ? worktreeFingerprint(meta.worktree) : null;
    const testRunning = idleWatch && activeBriefRuns(meta.worktree, step, now).length > 0;
    const toolRunningSinceMs = idleWatch ? await runningToolSince(loopHost, meta.agent, turn.turnId) : null;
    const lastRunMs = logged.length > 0 ? logged[logged.length - 1].mtimeMs : null;
    const codeSinceLastRun = lastRunMs !== null && codeEditedAfter(files, lastRunMs);
    const stored = { fingerprint: carried ? meta.mid_fingerprint || null : null, changed: carried ? meta.mid_changed || null : null };
    const { mid, evidence, signal, progressed, interrupt } = midTurnCheck({
      runs, codeSinceLastRun, fingerprint, now, mid: stored, step, subagents, testRunning, lastRunMs, toolRunningSinceMs, ack: ackOf(meta),
    });
    if (mid.fingerprint !== stored.fingerprint || mid.changed !== stored.changed) {
      writeFrontmatter(story.path, { mid_fingerprint: mid.fingerprint, mid_changed: mid.changed });
    }
    // Progress after a nudge starts the spell over.
    if (progressed) {
      if (meta.stuck_nudged || meta.mid_nudged) writeFrontmatter(story.path, { stuck_nudged: null, mid_nudged: null });
      return;
    }
    if (!evidence) return;
    // Already nudged (here or at a turn end), or stuck inside one call a steer can't reach: block, then
    // stop the running turn.
    if (interrupt || meta.stuck_nudged || (carried && meta.mid_nudged)) {
      block(story, `stuck: ${evidence}`, "stuck", true, signal ?? undefined);
      await loopHost
        .sendToStep(meta.agent, `The loop blocked this story as stuck: ${evidence}; stop and wait.`, { activeTurnBehavior: "interrupt" })
        .catch(() => undefined);
      return;
    }
    const text = nudgePrompt(`You look stuck: ${evidence}.`);
    await loopHost.sendToStep(meta.agent, text, { activeTurnBehavior: "steer" }).catch(() => undefined);
    // Idleness is judged again from the nudge, not from the stale edit time.
    const nudgedAt = new Date().toISOString();
    writeFrontmatter(story.path, { stuck_nudged: 1, mid_nudged: nudgedAt, mid_changed: nudgedAt });
  }

  // When the oldest tool call running in the agent's turn started, from the timeline's tail. Null when
  // none is running, or Paseo didn't answer, so missing data never counts against the step.
  async function runningToolSince(loopHost: LoopHost, agent: string, turnId: string): Promise<number | null> {
    try {
      const page = await loopHost.timelineTail(agent, { limit: 50 });
      if (!page || page.error) return null;
      return toolRunningSince(page.entries as readonly TimelineEntry[], turnId);
    } catch {
      return null;
    }
  }

  // A story's worktree was removed mid-step, so there is nothing to resume. Its work went somewhere,
  // usually a PR opened and merged outside the loop: hand an open or merged PR to the PR watcher so
  // the story stops holding a slot. A closed PR blocks it for you. No PR counts as a retry, since gh
  // being down looks the same, and blocks it past maxRetries.
  async function worktreeGone(loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, story: StoryFile) {
    const { meta } = story;
    const pr = meta.branch ? await prStatus(init.root, meta.branch) : null;
    if (pr?.state === "closed") {
      block(story, `Its worktree is gone and PR #${pr.number} was closed without merging.`, "pr");
      return;
    }
    if (!pr) {
      const retries = Number(meta.retries) || 0;
      if (retries >= config.maxRetries) block(story, `Its worktree is gone and ${meta.branch || "its branch"} has no PR.`, "pr");
      else writeFrontmatter(story.path, { retries: retries + 1 });
      return;
    }
    writeFrontmatter(story.path, { status: "pr-open", step: "pr", round: 1, cycle: null, agent: null, retries: null, pr: pr.number, ci: "pending" });
    const fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
    await watchPr(loopHost, config, init, phaseDir, fresh);
  }

  // A story the loop gave up on while its step's provider was hitting its plan limit: those retries
  // went into the wall, so it goes back to its step as a pause and resumes after the reset. A block
  // from well before the limit began (30 minutes' grace) had another cause and stays. `since` is when
  // this process first saw the limit, so after a restart only blocks from then on are recovered. Each
  // story is recovered once per limit (limit_recovered), so a long weekly limit can't loop it.
  async function recoverLimitBlock(loopHost: LoopHost, config: LoopConfig, init: Initiative, story: StoryFile) {
    const { meta } = story;
    const step = stepOf(meta.worktree, meta.step) as LoopStep;
    if (meta.status !== "blocked" || meta.block_kind !== "retry-limit" || !SUPERVISED_STEPS.has(step)) return false;
    const blockedAt = Date.parse(meta.blocked_at ?? "");
    const limit = Number.isNaN(blockedAt) ? null : await limitFor(loopHost, config, step, meta.worktree || null, init.root, init.slug);
    if (!limit || blockedAt < limit.since - LIMIT_GRACE_MS) return false;
    // Once per limit episode: a story that blocks again in the same one is broken, not caught by it.
    const episode = new Date(limit.since).toISOString();
    if (meta.limit_recovered === episode) return false;
    writeFrontmatter(story.path, {
      limit_recovered: episode,
      status: meta.blocked_from ?? null,
      blocked_reason: null,
      blocked_from: null,
      blocked_at: null,
      block_kind: null,
      retries: null,
      stalled: null,
      paused_until: limit.until.toISOString(),
      paused_for: limit.provider,
    });
    logLoop(story, `Loop paused ${story.id} (usage limit)`);
    return true;
  }

  // A story blocked on its PR (a conflict) goes back to pr-open once the PR merged elsewhere or no longer conflicts,
  // so a branch someone updated or a PR someone merged by hand is picked up without a click. A closed PR stays blocked.
  async function recheckPrBlock(loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, story: StoryFile) {
    const { meta } = story;
    const cwd = isCheckout(meta.worktree) ? meta.worktree : init.root;
    const pr = await prStatus(cwd, meta.pr || "");
    if (!pr || pr.state === "closed" || (pr.state !== "merged" && pr.conflicting)) return;
    writeFrontmatter(story.path, { status: "pr-open", blocked_reason: null, blocked_from: null, blocked_at: null, block_kind: null, conflict_fixer: null });
    const fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id);
    if (fresh) await watchPr(loopHost, config, init, phaseDir, fresh);
  }

  // Everything the loop does for one initiative on a tick: PRs, in-flight steps, then free slots.
  async function sweep(loopHost: LoopHost, config: LoopConfig, init: Initiative) {
    // A story a factory slice names belongs to the factory tick: one owner per story.
    const owned = await adoptedSet(init);
    for (const phaseDir of phaseDirs(init)) {
      for (const story of readStoryFiles(phaseDir)) {
        if (owned.has(storyKey(story.path))) continue;
        try {
          if (story.meta.status === "pr-open") await watchPr(loopHost, config, init, phaseDir, story);
          else if (story.meta.status === "blocked" && story.meta.block_kind === "pr" && story.meta.pr) {
            await recheckPrBlock(loopHost, config, init, phaseDir, story);
          } else if (initiativeLoopState(init.dir) === "on") {
            await reconcile(loopHost, config, init, phaseDir, story, false);
            let fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id);
            if (fresh && (await recoverLimitBlock(loopHost, config, init, fresh))) {
              fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id);
            }
            if (fresh) await supervise(loopHost, config, init, phaseDir, fresh, owned);
          }
        } catch (error) {
          console.warn("orchestrator: initiative loop", init.slug, story.id, error);
        }
      }
    }
    return advance(loopHost, config, init, owned);
  }

  // The story a loop agent's labels point at, or null when it is gone.
  function labelledStory(labels: Record<string, string>) {
    if (labels.kind !== KIND || !labels["loop-repo"] || !labels["loop-initiative"]) return null;
    let init: Initiative;
    try {
      init = initiativeAt(labels["loop-repo"], labels["loop-initiative"]);
    } catch {
      return null;
    }
    const phaseDir = join(init.dir, PHASES_DIR, labels["loop-phase"] ?? "");
    const story = readStoryFiles(phaseDir).find((item) => item.id === labels["loop-story"]);
    return story ? { init, phaseDir, story } : null;
  }

  // A story by its id in any phase of the initiative, with both, or null when either isn't there.
  function locateStory(input: StoryRef) {
    let init: Initiative;
    try {
      init = initiativeAt(input.repo, input.initiative);
    } catch {
      return null;
    }
    for (const phaseDir of phaseDirs(init)) {
      const story = readStoryFiles(phaseDir).find((item) => item.id === input.storyId);
      if (story) return { init, phaseDir, story };
    }
    return null;
  }

  const findStory = (input: StoryRef) => locateStory(input)?.story ?? null;

  // The initiatives whose loop is on, across the registered repos.
  function loopOnInitiatives(): Initiative[] {
    const found: Initiative[] = [];
    for (const root of readRegistry(registryFile)) {
      for (const slug of dirsIn(initiativesDir(root))) {
        try {
          const init = initiativeAt(root, slug);
          if (initiativeLoopState(init.dir) === "on") found.push(init);
        } catch {
          // An unreadable initiative is the tick's to report.
        }
      }
    }
    return found;
  }

  // The ready stories in a phase that fit the free slots under `limit`; `releasing` also counts legacy-held ones.
  async function startable(init: Initiative, phaseDir: string, limit: number, releasing: boolean): Promise<string[]> {
    const mine = await adoptedSet(init);
    const inFlight = readStoryFiles(phaseDir).filter(
      (story) => !mine.has(storyKey(story.path)) && (ACTIVE.has(story.meta.status ?? "") || story.meta.waiting_on === PERMISSION),
    ).length;
    return readyStories(init, phaseDir, mine, releasing).slice(0, Math.max(0, limit - inFlight)).map((story) => story.id);
  }

  // Runs inside the serial chain. `phase` is the phase folder name.
  function setPhaseHold(input: PhaseRef, on: boolean): PhaseControlResult {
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
  function writeTodoStory(input: StoryRef, fields: Record<string, string>): StoryControlResult {
    const story = findStory(input);
    if (!story) return { error: `${input.storyId} isn't on that board.`, status: null };
    const status = story.meta.status || "todo";
    if (status !== "todo") return { error: `${story.id} is now ${status}, not new.`, status };
    writeFrontmatter(story.path, fields);
    return { error: null, status };
  }

  return {
    rememberHost(next: LoopHost) {
      host = next;
    },

    start(loopHost: LoopHost, input: { repo: string; initiative: string }) {
      host = loopHost;
      return serial(async () => {
        try {
          const init = initiativeAt(input.repo, input.initiative);
          register(registryFile, init.root);
          writeFrontmatter(join(init.dir, "initiative.md"), { loop: "on" });
          await refreshLimits(loopHost);
          const result = await sweep(loopHost, await readConfig(), init);
          return { ok: true, error: null, ...result };
        } catch (cause) {
          return { ok: false, error: cause instanceof Error ? cause.message : String(cause), started: [], reason: "" };
        }
      });
    },

    stop(input: { repo: string; initiative: string }) {
      return serial(async () => {
        try {
          const init = initiativeAt(input.repo, input.initiative);
          writeFrontmatter(join(init.dir, "initiative.md"), { loop: "off" });
          return { ok: true, error: null };
        } catch (cause) {
          return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
        }
      });
    },

    // A fresh compact's prompt for a loop agent: its step prompt rebuilt from the story files, plus
    // the resume line. A cycle agent gets its cycle and the plan back, as startStep gave them.
    // A Fix CI resume has no failure report; the prompt points at the PR's checks.
    async resumePrompt(labels: Record<string, string>): Promise<string | null> {
      const loopStory = labelledStory(labels);
      const found = loopStory
        ? { story: loopStory.story, ctx: storyContext(loopStory.init, loopStory.phaseDir, loopStory.story) }
        : await sliceStory(readFactoryRoot, labels);
      const step = labelStep(labels) as LoopStep;
      if (!found || !step || !(step in STEP_LABELS)) return null;
      const { ctx } = found;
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
        ? await prepareStepRuntime(worktree, step, { base: ctx.base, state, cycle }).catch((error) => runtimeFailure(step, error))
        : {};
      const featureMap = worktree
        ? await prepareFeatureMap(worktree, step, { base: ctx.base, state }).catch((error) => featureMapFailure(step, error))
        : {};
      const prompt = stepPrompt(step, ctx, {
        round,
        cycle,
        cycles,
        ...runtime,
        ...featureMap,
        plan: readSection(state, "Plan"),
        missing: found.story.meta.worktree ? planMissing(step, state, found.story.meta.worktree) : [],
        skills: await resumeSkills(step, found.story.meta, round),
        testingSkill: found.story.meta.worktree
          ? (await prepareTestingSkill(found.story.meta.worktree, step).catch(() => ({ path: undefined }))).path
          : undefined,
        ...(light ? { light: true } : {}),
      });
      return `${prompt}\n\n${RESUME_LINE}`;
    },

    // After a fresh compact, the story's `agent:` follows the new session. Only when it still
    // names the old one, so a step that already moved on is left alone.
    handOver(labels: Record<string, string>, fromId: string, toId: string): Promise<void> {
      return serial(async () => {
        const found = labelledStory(labels);
        if (found) {
          if (found.story.meta.agent === fromId) writeFrontmatter(found.story.path, { agent: toId });
          return;
        }
        // A slice agent: its state.md and its story each follow the new session.
        const slice = await sliceStory(readFactoryRoot, labels);
        if (!slice) return;
        if (slice.story.meta.agent === fromId) writeFrontmatter(slice.story.path, { agent: toId });
        if (slice.slice.state.agent === fromId) writeSliceState(slice.root, slice.mission, slice.slice.id, { agent: toId });
      });
    },

    // Whether this session still owns its step: the story's `agent:` is it and the step's marker is
    // `<step>-running`. A step that wrote `-done` or moved on is not, so the context watch leaves it alone.
    stepActive(labels: Record<string, string>, agentId: string): Promise<boolean> {
      return serial(async () => {
        const found = labelledStory(labels) ?? (await sliceStory(readFactoryRoot, labels));
        const step = labels["loop-step"];
        const worktree = found?.story.meta.worktree;
        if (!found || !step || !worktree || found.story.meta.agent !== agentId) return false;
        return readMarker(readText(stateFile(worktree))).marker === `${labelStep(labels)}-running`;
      });
    },

    // A story's gate fields, from whichever phase holds it; null when the initiative or story isn't there.
    gateStory(input: StoryRef) {
      return serial(async () => {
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
      return serial(async () => {
        const found = locateStory(input);
        return found ? adopted(found.init, found.story) : false;
      });
    },

    // Whether the story's step marker is still `<step>-running`; false when there is no step or worktree.
    stepRunning(input: StoryRef): Promise<boolean> {
      return serial(async () => {
        const meta = findStory(input)?.meta;
        if (!meta?.step || !meta.worktree) return false;
        return readMarker(readText(stateFile(meta.worktree))).marker === `${stepOf(meta.worktree, meta.step)}-running`;
      });
    },

    // A gate action got the agent going again: the story goes back to the step it blocked from, with
    // its retries reset, so the marker flow and supervision pick it up. A CI block gets a fresh fix
    // budget, and a step block's marker goes back to running so reconcile doesn't block it again.
    // Only a blocked story that knows where it came from moves; anything else is left alone.
    reopen(input: StoryRef): Promise<void> {
      return serial(async () => {
        await reopenFound(locateStory(input));
      });
    },

    // Resume agent on a stuck block: reopens like `reopen`, then acknowledges the signal that blocked it
    // (reopen clears the stuck fields, so the ack goes after). Anything but a stuck block is refused with
    // the story's state and left alone. A block from before `stuck_signal` existed resumes with no ack.
    resumeStuck(input: StoryRef): Promise<{ error: string | null; signal: StuckSignal | null }> {
      return serial(async () => {
        const found = locateStory(input);
        if (!found) return { error: `${input.storyId} isn't on that board.`, signal: null };
        const { id, meta } = found.story;
        if (meta.status !== "blocked") return { error: `${id} is now ${meta.status ?? "unknown"}, not blocked.`, signal: null };
        if (meta.block_kind !== "stuck") return { error: `${id} is blocked on ${meta.block_kind || "something else"}, not stuck.`, signal: null };
        const signal = (meta.stuck_signal || null) as StuckSignal | null;
        if (!(await reopenFound(found))) return { error: `${id} can't be resumed from here.`, signal: null };
        if (signal) writeFrontmatter(found.story.path, { stuck_ack: signal });
        return { error: null, signal };
      });
    },

    // Pause after step: marks (or unmarks) a running story so reconcile stops at its next step boundary.
    // Anything not running is refused with its current state and left alone.
    setPauseAfterStep(input: StoryRef, on: boolean): Promise<StoryControlResult> {
      return serial(async () => {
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
      return serial(async () => setPhaseHold(input, true));
    },

    // Release phase: clears the hold. A phase that isn't held is refused. The next tick starts its stories.
    releasePhase(input: PhaseRef): Promise<PhaseControlResult> {
      return serial(async () => setPhaseHold(input, false));
    },

    // Keep on a New-story card: marks the story seen. Only a todo story can be kept; one that moved on is refused.
    markDiscovered(input: StoryRef): Promise<StoryControlResult> {
      return serial(async () => writeTodoStory(input, { discovered_seen: "true" }));
    },

    // Hold story on a New-story card: `hold: true` makes `advance` skip it. Same refusal as Keep.
    holdStory(input: StoryRef): Promise<StoryControlResult> {
      return serial(async () => writeTodoStory(input, { hold: "true" }));
    },

    // The ids of the stories that would start in a phase now (once released, if it is held): ready ones that fit
    // the free slots. `parallel` defaults to the loop's setting; the Control Room passes a proposed value.
    async wouldStart(input: PhaseRef, parallel?: number): Promise<string[]> {
      const limit = parallel ?? (await readConfig()).parallel;
      return serial(async () => {
        const init = initiativeAt(input.repo, input.initiative);
        const phaseDir = phaseDirs(init).find((dir) => basename(dir) === input.phase);
        if (!phaseDir) return [];
        return startable(init, phaseDir, limit, true);
      });
    },

    // The ids a proposed parallel value would start now across every loop-on initiative: each one's active
    // phase, unless it is held. Same rule as `fill`, so the confirm lists exactly what starts.
    async wouldStartAll(parallel: number): Promise<string[]> {
      return serial(async () => {
        const ids: string[] = [];
        for (const init of loopOnInitiatives()) {
          const { phaseDir, done } = activePhase(init);
          if (done || !phaseDir || phaseHeld(phaseDir)) continue;
          ids.push(...(await startable(init, phaseDir, parallel, false)));
        }
        return ids;
      });
    },

    // One advance per loop-on initiative, so a raised parallel value starts its stories now, not at the next tick.
    // Returns the ids it started. Without the Paseo host it does nothing and the next tick fills.
    fill(): Promise<string[]> {
      const loopHost = host;
      if (!loopHost) return Promise.resolve([]);
      return serial(async () => {
        const config = await readConfig();
        const started: string[] = [];
        for (const init of loopOnInitiatives()) {
          try {
            started.push(...(await advance(loopHost, config, init)).started.map((item) => item.story));
          } catch (error) {
            console.warn("orchestrator: initiative loop fill", init.slug, error);
          }
        }
        return started;
      });
    },

    // Pause story on a stuck card: the stopped story becomes a manager pause, keeping where it blocked from.
    pauseStory(input: StoryRef): Promise<StoryControlResult> {
      return serial(async () => {
        const story = findStory(input);
        if (!story) return { error: `${input.storyId} isn't on that board.`, status: null };
        const { status, block_kind: kind } = story.meta;
        if (status !== "blocked" || kind !== "stuck") {
          return { error: `${story.id} is ${status === "blocked" ? `blocked on ${kind || "something else"}` : (status ?? "unknown")}, not stuck.`, status: status ?? null };
        }
        // Keep the stuck signal: Resume acknowledges it, as Resume agent does, so the story isn't blocked again for the same signal.
        writeFrontmatter(story.path, { ...STUCK_CLEAR, block_kind: "manager-pause", stuck_signal: story.meta.stuck_signal || null });
        return { error: null, status: "blocked" };
      });
    },

    // Resume on a manager pause: reopens like `reopen`, then one tick so the next step starts at once.
    async resumeManagerPause(input: StoryRef): Promise<StoryControlResult> {
      const result = await serial(async (): Promise<StoryControlResult> => {
        const found = locateStory(input);
        if (!found) return { error: `${input.storyId} isn't on that board.`, status: null };
        const { id, meta } = found.story;
        const status = meta.status ?? null;
        if (status !== "blocked" || meta.block_kind !== "manager-pause") {
          return { error: `${id} is ${status === "blocked" ? `blocked on ${meta.block_kind || "something else"}` : (status ?? "unknown")}, not paused.`, status };
        }
        const signal = (meta.stuck_signal || null) as StuckSignal | null;
        if (!(await reopenFound(found))) return { error: `${id} can't be resumed from here.`, status };
        // A pause that began on a stuck block: acknowledge the signal, as Resume agent does.
        if (signal) writeFrontmatter(found.story.path, { stuck_ack: signal });
        return { error: null, status: found.story.meta.blocked_from ?? null };
      });
      if (!result.error) await this.tick();
      return result;
    },

    // Resume now: clears a usage pause whose reset has passed. A pause that is unset or still ahead is refused.
    clearPause(input: StoryRef): Promise<{ error: string | null }> {
      return serial(async () => {
        const story = findStory(input);
        if (!story) return { error: `${input.storyId} isn't on that board.` };
        const until = Date.parse(story.meta.paused_until ?? "");
        if (Number.isNaN(until)) return { error: `${story.id} isn't paused.` };
        if (Date.now() < until) return { error: `${story.id}'s usage pause hasn't reset yet.` };
        writeFrontmatter(story.path, { paused_until: null, paused_for: null });
        logLoop(story, `Loop resumed ${story.id}`);
        return { error: null };
      });
    },

    // Continue on a cost-cap block (or Retry on one that was left): the story's cap goes up by the base
    // cap and the story goes back to the step it blocked from. The state.md marker is left as it is, so
    // the caller decides whether anything needs waking. Any other block is refused and left alone.
    raiseCap(input: StoryRef): Promise<void> {
      return serial(async () => {
        const story = locateStory(input)?.story;
        if (!story || !readCost) return;
        const base = await readCost.cap();
        await raiseCapTo(input, storyCap(story.meta, base) + base);
      });
    },

    // Raise the story's cap to the chosen figure and reopen it. A cap at or below what the story has spent
    // (storyCost over the telemetry rows, as the cap check reads it) and a story not blocked on a cost cap
    // are refused and left alone.
    raiseCapTo(input: StoryRef, capUsd: number): Promise<{ error: string | null }> {
      return serial(() => raiseCapTo(input, capUsd));
    },

    // The story's cap and the base cap, for the confirm; null when the story or the cost reads are missing.
    async capInfo(input: StoryRef): Promise<{ capUsd: number; baseUsd: number } | null> {
      const story = locateStory(input)?.story;
      if (!story || !readCost) return null;
      const baseUsd = await readCost.cap();
      return { capUsd: storyCap(story.meta, baseUsd), baseUsd };
    },

    // The story's round, its limit with any granted rounds, and its open blocking findings, for the confirm.
    async roundInfo(input: StoryRef): Promise<{ round: number; limit: number; findings: string[] } | null> {
      const story = locateStory(input)?.story;
      if (!story) return null;
      const { meta, meta: { worktree } } = story;
      const state = worktree ? readText(stateFile(worktree)) : "";
      const findings = readFindings(state)
        .filter((finding) => !finding.done && finding.severity === "blocking")
        .map((finding) => finding.text);
      return { round: Number(meta.round) || 1, limit: reviewLimit((await readConfig()).reviewRounds, meta.extra_rounds), findings };
    },

    // Grant one more review round: only a story blocked at the round limit (a step block on Review whose reason
    // is afterReview's round-limit wording). Writes extra_rounds + 1, then starts Implement for the next round;
    // startStep clears the block, and the prompt for a later round works from ## Review findings.
    grantRound(loopHost: LoopHost, input: StoryRef): Promise<{ error: string | null }> {
      host = loopHost;
      return serial(async () => {
        const found = locateStory(input);
        if (!found) return { error: `${input.storyId} isn't on that board.` };
        const { init, phaseDir, story } = found;
        const { meta } = story;
        if (meta.status !== "blocked" || meta.block_kind !== "step" || stepOf(meta.worktree, meta.step) !== "review" || !roundLimitBlock(meta.blocked_reason ?? "")) {
          return { error: `${story.id} isn't blocked at the review round limit.` };
        }
        if (await adopted(init, story)) return { error: FACTORY_OWNS(story) };
        const before = Math.floor(Number(meta.extra_rounds)) || 0;
        const round = (Number(meta.round) || 1) + 1;
        // Written first, and put back when no agent started, so a refused or failed start
        // never counts a round the person didn't get.
        writeFrontmatter(story.path, { extra_rounds: before + 1 });
        try {
          const tree = meta.worktree ? treeOf(meta.worktree) : null, to = tree && phaseOf(tree, edge(tree, meta.step ?? "", "fail") ?? "");
          const agentId = await startStep(loopHost, await readConfig(), init, phaseDir, story, (to && behaviourStep(to.kind)) || "implement", round, { phase: to?.id });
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
      return serial(async () => {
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
      host = loopHost;
      return serial(async () => {
        const found = locateStory(input);
        if (!found) return { ok: false, error: `${input.storyId} isn't on that board.`, agentId: null };
        const { init, phaseDir, story } = found;
        const { meta } = story;
        if (await adopted(init, story)) return { ok: false, error: FACTORY_OWNS(story), agentId: null };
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
        if (readCost && (meta.block_kind === "cost-cap" || meta.block_kind === "cost-cap-left")) {
          const base = await readCost.cap();
          const spent = storyCost(await readCost.rows(), { initiative: init.slug, story: story.id }) ?? 0;
          if (options.capUsd !== undefined && !(options.capUsd > spent)) {
            return { ok: false, error: `${story.id}'s cap must be above its spend of ${spent.toFixed(2)}.`, agentId: null };
          }
          const raised = options.capUsd ?? storyCap(story.meta, base) + base;
          writeFrontmatter(story.path, { cost_cap_usd: raised });
          // The default raise is the loop's own; a cap a person typed is theirs.
          if (options.capUsd === undefined) logLoop(story, `Loop raised ${story.id}'s cap to ${budgetMoney(raised)} before retrying`);
          else logLoop(story, `You raised ${story.id}'s cap to ${budgetMoney(raised)} before retrying`, "you");
        }
        try {
          const state = meta.worktree ? readText(stateFile(meta.worktree)) : "";
          const cycle = meta.cycle ? readCycles(state).find((item) => String(item.number) === meta.cycle) : undefined;
          const cycles = meta.cycles === "subagents" ? readCycles(state).filter((item) => !item.done) : undefined;
          const agentId = await startStep(loopHost, await readConfig(), init, phaseDir, story, step, Number(meta.round) || 1, {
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

    // The story's PR number while that PR is closed, so Retry doesn't reopen a PR block that would
    // block again; null when it's open, merged, unknown or there is none. gh runs outside the chain.
    async closedPr(input: StoryRef): Promise<number | null> {
      const found = await serial(async () => locateStory(input));
      const target = found ? found.story.meta.pr || found.story.meta.branch : "";
      if (!found || !target) return null;
      const pr = await prStatus(found.init.root, target);
      return pr?.state === "closed" ? pr.number : null;
    },

    // The open PR's number, url, head and CI state, for the merge confirm; null when the story has no
    // PR to read. Read off the chain, like closedPr.
    async mergeInfo(input: StoryRef): Promise<{ pr: number; url: string; headSha: string; ci: CiState } | null> {
      const found = await serial(async () => locateStory(input));
      const target = found ? found.story.meta.pr || found.story.meta.branch : "";
      if (!found || !target) return null;
      const pr = await prStatus(found.init.root, target);
      if (!pr || pr.state === "closed") return null;
      return { pr: pr.number, url: pr.url, headSha: pr.headSha, ci: pr.state === "no-checks" ? "none" : pr.state === "merged" ? "green" : pr.state };
    },

    // Merge the head you confirmed. Runs on the chain, so it can't race an auto-merge: whichever runs second
    // sees the PR merged and just records it. A moved head or a PR that isn't green is refused.
    mergeStory(input: StoryRef, headSha: string): Promise<{ ok: boolean; error: string | null }> {
      return serial(async () => {
        const found = locateStory(input);
        if (!found) return { ok: false, error: `${input.storyId} isn't on that board.` };
        const { init, story } = found;
        const { meta } = story;
        if (meta.status !== "pr-open" || !meta.pr) return { ok: false, error: `${story.id} has no open PR to merge.` };
        if (await adopted(init, story)) return { ok: false, error: FACTORY_OWNS(story) };
        if (!host) return { ok: false, error: "The loop isn't connected to Paseo." };
        const cwd = isCheckout(meta.worktree) ? meta.worktree : init.root;
        const pr = await prStatus(cwd, meta.pr);
        if (!pr) return { ok: false, error: `Couldn't read PR #${meta.pr}.` };
        if (pr.state === "merged") {
          await recordMerged(host, init, story, pr);
          return { ok: true, error: null };
        }
        if (pr.state === "closed") return { ok: false, error: `PR #${pr.number} was closed without merging.` };
        if (pr.headSha !== headSha) return { ok: false, error: `PR #${pr.number} has new commits; check CI again` };
        if (pr.state !== "green") return { ok: false, error: `PR #${pr.number} isn't green; check CI again` };
        try {
          await mergePr(cwd, pr.number, headSha);
        } catch (error) {
          // It may have merged meanwhile (GitHub's own auto-merge): that is a merge, not a failure.
          const again = await prStatus(cwd, pr.number);
          if (again?.state === "merged") {
            await recordMerged(host, init, story, again);
            return { ok: true, error: null };
          }
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        const merged = await prStatus(cwd, pr.number);
        if (merged?.state === "merged") await recordMerged(host, init, story, merged);
        return { ok: true, error: null };
      });
    },

    // Start one agent to merge the base into a conflict-blocked story's branch, resolve, test, commit and push.
    // Runs on the chain; a fixer that is still running refuses a second.
    fixConflicts(loopHost: LoopHost, input: StoryRef): Promise<{ agentId: string | null; error: string | null }> {
      return serial(async () => {
        const fail = (error: string) => ({ agentId: null, error });
        const found = locateStory(input);
        if (!found) return fail(`${input.storyId} isn't on that board.`);
        const { init, story } = found;
        const { meta } = story;
        if (meta.status !== "blocked" || meta.block_kind !== "pr" || !conflictBlock(meta.blocked_reason ?? "")) {
          return fail(`${story.id} isn't blocked on a PR conflict.`);
        }
        if (await adopted(init, story)) return fail(FACTORY_OWNS(story));
        if (!meta.workspace || !meta.worktree || !meta.branch) return fail(`${story.id} has no workspace.`);
        if (meta.conflict_fixer) {
          const status = (await loopHost.refreshSession(meta.conflict_fixer))?.status;
          if (status === "running" || status === "initializing") return fail("A conflict fixer is already running");
        }
        const agentConfig = await stepAgentConfig(loopHost, await readConfig(), "fix", meta.worktree, init.root, init.slug);
        if (!agentConfig) return fail("Couldn't read the agent config.");
        const base = conflictBase(meta.base);
        try {
          const agent = await loopHost.startStepAgent(meta.workspace, {
            title: `${MARK} ${story.id} · Fix conflicts — ${meta.title || story.id}`.slice(0, 60),
            config: agentConfig,
            prompt: conflictFixerPrompt(meta.branch, base),
            labels: {
              kind: "conflict-fixer",
              "loop-repo": init.root,
              "loop-initiative": init.slug,
              "loop-phase": basename(dirname(dirname(story.path))),
              "loop-story": story.id,
            },
          });
          writeFrontmatter(story.path, { conflict_fixer: agent.id });
          return { agentId: agent.id, error: null };
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      });
    },

    onTurnEnded(loopHost: LoopHost, event: LoopTurnEnded) {
      host = loopHost;
      const outcome = event.outcome;
      return serial(async () => {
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
        // You stopped it: the loop leaves it to you.
        if (outcome.kind === "canceled") return;
        // A factory slice's seat is the factory's: index.server.ts hands its turn to factorySeatTurnEnded first.
        if (labels.kind === "factory-seat") return;
        if (labels.kind !== KIND || !labels["loop-repo"] || !labels["loop-initiative"]) return;
        const init = initiativeAt(labels["loop-repo"], labels["loop-initiative"]);
        const phaseDir = join(init.dir, PHASES_DIR, labels["loop-phase"] ?? "");
        const story = readStoryFiles(phaseDir).find((item) => item.id === labels["loop-story"]);
        if (!story) return;
        if (await adopted(init, story)) return;
        if (labelStep(labels) === "fix") {
          if (outcome.kind === "completed") await finishFix(story);
          return;
        }
        // Only the story's current step (and cycle, or parent) moves it on; an older session talking doesn't.
        if (labels["loop-step"] !== story.meta.step) return;
        if ((labels["loop-cycle"] ?? "") !== (story.meta.cycle ?? "")) return;
        if ((labels["loop-cycles"] ?? "") !== (story.meta.cycles ?? "")) return;
        // The cost cap: a story at or over it blocks before anything new starts. This turn's cost is the
        // agent's live figure, since the context watch may not have written its row yet. A story that is
        // already blocked keeps the block it has, so Retry still knows what to redo.
        if (readCost && story.meta.status !== "pr-open" && story.meta.status !== "blocked") {
          const live = refreshed?.lastUsage?.totalCostUsd;
          const spent = storyCost(
            await readCost.rows(),
            { initiative: labels["loop-initiative"], story: story.id },
            typeof live === "number" ? { agentId: event.agentId, costUsd: live } : undefined,
          );
          const cap = storyCap(story.meta, await readCost.cap());
          if (spent !== null && cap > 0 && spent >= cap) {
            block(story, `cost cap ($${spent.toFixed(2)} of ${budgetMoney(cap)})`, "cost-cap");
            onCostCap?.(event.agentId);
            return;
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
                ? { paused_until: resumeAt.toISOString(), stalled: null }
                : { stalled: `Its last turn failed: ${outcome.message}` },
            );
            if (resumeAt) logLoop(story, `Loop paused ${story.id} (usage limit)`);
          }
          return;
        }
        await reconcile(loopHost, await readConfig(), init, phaseDir, story, true);
        // Still running its step after the turn: the session stopped without its marker.
        const after = readStoryFiles(phaseDir).find((item) => item.id === story.id);
        const state = after?.meta.worktree ? readText(stateFile(after.meta.worktree)) : "";
        if (
          after?.meta.agent === event.agentId &&
          after.meta.worktree &&
          SUPERVISED.has(after.meta.status ?? "") &&
          SUPERVISED_STEPS.has(stepOf(after.meta.worktree, after.meta.step)) &&
          readMarker(state).marker === `${stepOf(after.meta.worktree, after.meta.step)}-running`
        ) {
          const turn = turnItems(event.timeline);
          // A parent that ticked a cycle since the last turn end is making progress: its retries start
          // over. One whose turn ended on a subagent call is waiting on it, and that isn't a stall until
          // the wait outlasts SUBAGENT_WAIT_MS (supervise).
          const ticked = readCycles(state).filter((cycle) => cycle.done).length;
          const before = Number(after.meta.ticked_cycles) || 0;
          const lastCall = turn.filter((item) => item.type === "tool_call").at(-1);
          const waiting = lastCall?.detail?.type === "sub_agent";
          writeFrontmatter(after.path, {
            ...(ticked !== before ? { ticked_cycles: ticked || null } : {}),
            ...(ticked > before ? { retries: null } : {}),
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
            writeFrontmatter(after.path, { paused_until: resumeAt.toISOString(), paused_for: "claude", stalled: null });
            logLoop(after, `Loop paused ${after.id} (usage limit)`);
            return;
          }
          const { evidence, signal } = carryStuck(after.path, after.meta, turn, {
            step: after.meta.step ?? null,
            subagents: after.meta.cycles === "subagents",
            stuckTurns: (await readConfig()).stuckTurns,
          });
          if (evidence && after.meta.stuck_nudged) {
            block(after, `stuck: ${evidence}`, "stuck", true, signal ?? undefined);
          } else if (evidence) {
            const why = `You look stuck: ${evidence}.`;
            // Unsent, the session would sit idle with nothing for the tick to act on: stall it instead.
            const sent = await loopHost.sendToStep(event.agentId, nudgePrompt(why)).then(() => true, () => false);
            writeFrontmatter(after.path, sent ? { stuck_nudged: 1 } : { stalled: why });
          } else if (!waiting) {
            writeFrontmatter(after.path, { stalled: "It ended its turn without writing the step's marker." });
          }
        }
        await advance(loopHost, await readConfig(), init);
      });
    },

    // A step session asked for permission: the story blocks until it's answered, so it shows as
    // needing you. It keeps its slot, since its session is still open.
    onPermissionRequested(loopHost: LoopHost, event: LoopPermissionRequested) {
      host = loopHost;
      return serial(async () => {
        const session = await loopHost.refreshSession(event.agentId);
        const found = labelledStory(session?.labels ?? {});
        if (!found || found.story.meta.agent !== event.agentId || !SUPERVISED.has(found.story.meta.status ?? "")) return;
        if (await adopted(found.init, found.story)) return;
        block(found.story, `Waiting on permission: ${event.request.title || event.request.name}. Answer it in the session.`, undefined, false);
        writeFrontmatter(found.story.path, { waiting_on: PERMISSION });
      });
    },

    // The permission was answered: the story goes back to the step it was on.
    onPermissionResolved(loopHost: LoopHost, event: LoopPermissionResolved) {
      host = loopHost;
      return serial(async () => {
        const session = await loopHost.refreshSession(event.agentId);
        const found = labelledStory(session?.labels ?? {});
        const meta = found?.story.meta;
        if (!found || !meta || meta.waiting_on !== PERMISSION || meta.agent !== event.agentId) return;
        if (await adopted(found.init, found.story)) return;
        writeFrontmatter(found.story.path, {
          status: meta.blocked_from || "todo",
          blocked_reason: null,
          blocked_from: null,
          blocked_at: null,
          waiting_on: null,
        });
      });
    },

    tick() {
      const loopHost = host;
      if (!loopHost) return Promise.resolve();
      return serial(async () => {
        const config = await readConfig();
        await refreshLimits(loopHost);
        const swept: Initiative[] = [];
        for (const root of readRegistry(registryFile)) {
          for (const slug of dirsIn(initiativesDir(root))) {
            try {
              const init = initiativeAt(root, slug);
              if (initiativeLoopState(init.dir) === "off" && !hasOpenPr(init)) continue;
              swept.push(init);
              await sweep(loopHost, config, init);
            } catch (error) {
              console.warn("orchestrator: initiative loop tick", root, slug, error);
            }
          }
        }
        if (managerPush && config.managerPush !== false) {
          // The stories as the sweep left them, minus the factory's own (the factory tick tells the manager about those).
          // The push runs off the chain: a slow or failing send never holds this tick or the next.
          try {
            const targets: PushTarget[] = [];
            for (const init of swept) {
              // One unreadable initiative doesn't keep the others' events from their managers.
              try {
                const owned = await adoptedSet(init);
                const stories = phaseDirs(init).flatMap((dir) => readStoryFiles(dir)).filter((story) => !owned.has(storyKey(story.path)));
                targets.push({ root: init.root, slug: init.slug, stories });
              } catch (error) {
                console.warn("orchestrator: manager push skipped an initiative", init.root, init.slug, error);
              }
            }
            void managerPush.schedule(loopHost, targets);
          } catch (error) {
            console.warn("orchestrator: manager push", error);
          }
        }
      });
    },
  };
}

// A stopped initiative still records merges and CI for PRs it opened.
function hasOpenPr(init: Initiative) {
  return phaseDirs(init).some((dir) => readStoryFiles(dir).some((story) => story.meta.status === "pr-open"));
}
