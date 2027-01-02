import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Factory, type FactoryPhase, type FactorySeat, type FactorySlice, heldBy, mergeWatch, runnableSlices } from "../../shared/factory";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { type AgentCreateConfig, type AgentProfile, materializeProfile, pickProfile, profileForTier, seatProfile } from "../../shared/agent-runner";
import type { Phase, SkillSource } from "../../shared/pipeline";
import { branchName } from "../../shared/naming";
import type { LoopHost } from "../../shared/loop-host";
import type { LoopStep, StoryContext } from "../../shared/story-method";
import { MARKERS } from "../../shared/story-method";
import {
  type ManagerPaseo,
  MANAGER_MODELS,
  REPO_SEAT_FALLBACKS,
  REPO_SEAT_MODELS,
  isOrchestratorRepo,
  managerModelsFor,
  missingManagerModel,
  sliceRepoRoot,
  usesProductPlanReviewDefaults,
} from "./manager";
import { resolveSliceRepo, sliceRepoFolder } from "./repo";
import { ensureSliceWorkspace } from "./slice-workspace";
import { answerSeatPrompts, type PromptAnswer, type SeatPrompt } from "./prompts";
import { factoryDir, factoryTick, readFactory, readSlice, sliceDir, writeSliceState } from "./layout";
import { onFactorySliceMerged, type FactoryMemoryPorts } from "./memory";
import { sliceHarness } from "./slice-harness";
import { factorySubtractLine, gateFactorySubtraction, recordSliceNetLines } from "./subtraction-gate";
import { missionModelsApply, missionSeatModel } from "../mission-models";
import {
  FIX_LIST,
  deltaReviewLines,
  REFOCUS,
  STALL_MINUTES,
  TEST_DONE,
  TEST_FAILED,
  UNDO_GUARD,
  block,
  confirmDead,
  finishBuildSeat,
  finishFromEvidence,
  leaveBuild,
  leaveTest,
  listedSeatAgent,
  logStall,
  noteSeatStart,
  retireAgent,
  retryRoundNudge,
  seatLabelMismatch,
  seatTurnIdle,
  sliceAgentStale,
  sliceCostCap,
  sliceSpendKey,
  sliceTicket,
  stallEmptyBuild,
  stallTimedOut,
  startSeat,
  touchIdleSince,
  blockSliceOnGuardrail,
} from "./phases";
import { leaveReview, leaveShip } from "./ship";
import { GuardrailRefusal, type GuardrailPorts } from "../guardrail-calls";
import { closeSlices, runRequestedSweep } from "./workspace";
import { cleanFinishedWpEnvs } from "./wp-env";
import { setupGate } from "./preflight";
import { e2eBusyFor, nightlySuite } from "./e2e";
import { followupCheckGate } from "./followup-check";
import { expandHome } from "./repo";
import { infraHoldGate, infraRetry } from "./infra";
import { factorySeatBlocked, humanCaptureGate, noteRespawn, roundCapGate, shipProvenLines, stuckHoldGate } from "./stuck-cap";
import { missionHooks } from "../mission-hooks";
import { frontmatter, writeFrontmatter } from "../harness-layout";
import { type FailingCheck, type PrStatus, prStatus } from "../pr-checks";
import type { ReadCost } from "../initiative-loop";
import type { OpenedPr } from "../story-git";
import { MARK } from "../story-steps";
import { fileSource } from "../repo-targets";
import { promoteRoutes, rollbackPromotions } from "../initiative-loop/model-routing";
import type { StoryFile } from "../initiative-loop/common";
import type { VerifyDriver } from "../verify-gate";

// The seat that works each phase. The manager owns `spec`, which the tick doesn't deliver.
const SEATS: Partial<Record<FactoryPhase, string>> = {
  design: "design",
  build: "builder",
  test: "qa",
  review: "reviewer",
  ship: "builder",
};

// The loop statuses whose step session the loop itself still supervises.
const LOOP_STEPS = new Set(["planning", "implementing", "reviewing"]);

// What the tick needs of Paseo; tests pass a fake. The same shape the manager uses, minus the steer.
export type TickPaseo = {
  // The loop's own host: a fresh slice gets its workspace and worktree from it. Absent in a handle that can't make one.
  host?: LoopHost;
  // What `launchStep` needs to run a loop step in a slice's worktree. Absent in a handle that can't: build then falls through to seat supervision.
  steps?: {
    api: PluginHandlerContext["paseo"];
    readPipeline: () => Promise<{ phases: Phase[]; sources: SkillSource[] }>;
    // The runner config for a step: the loop picks a per-step profile, so the step is passed.
    readAgentConfig: (step: LoopStep, mission?: string) => Promise<AgentCreateConfig>;
  };
  // The telemetry rows and base cap a slice's spend and cap are read from, for the round 3 nudge and the build, test and review cost cap. Absent: the nudge leaves spend out and the slice is not capped.
  cost?: ReadCost;
  // Commits a finished Implement's work (`commitStory` when absent).
  commit?: (cwd: string, message: string) => Promise<boolean>;
  // The ship phase's git and gh, each defaulting to the real one (`openStoryPr`, `prStatus`, `failureReport`, `pushStoryFix`). There is no merge port: the tick never merges.
  openPr?: (cwd: string, input: { id: string; title: string; jira: boolean; branch: string; base: string; subject?: string; unfixed?: string[]; draft?: boolean }, beforePush?: () => Promise<boolean>) => Promise<OpenedPr | null>;
  prStatus?: (cwd: string, pr: number | string) => Promise<PrStatus | null>;
  failureReport?: (cwd: string, failing: FailingCheck[]) => Promise<string>;
  push?: (cwd: string, message: string, beforePush?: () => Promise<boolean>) => Promise<unknown>;
  // The home folder slice Debrief folders live under, deleted when a slice ends; absent, nothing is deleted.
  debriefHome?: string;
  // Closes a Jira issue when a slice's PR merges (`closeIssue` in the real wiring), reporting failure instead of throwing. Absent: no ticket is closed.
  closeTicket?: (key: string) => Promise<{ ok: boolean; error: string | null }>;
  // Whether a merge closes its ticket, for the repo the slice's worktree is in (the user's `closeOnMerge` setting with the repo's override). Absent: no ticket is closed.
  closeOnMerge?: (cwd: string) => boolean | Promise<boolean>;
  // One line to the factory manager as a steer (`steerManager` in the real wiring). The optional mission id routes to that
  // mission's manager when set. Absent: the slice still records its state, nothing is sent.
  steer?: (line: string, mission?: string) => Promise<unknown>;
  // A message to a slice agent's session, for the plan gate's approval.
  send?: (agentId: string, text: string) => Promise<unknown>;
  // The Paseo agent profiles and the runner's profile id, to resolve a seat's profile. Absent or failing: this repo's seats start on MANAGER_MODELS.
  profiles?: () => Promise<{ list: AgentProfile[]; runnerProfileId: string }>;
  // The clock for how long a seat has waited on a permission prompt (`Date.now` when absent).
  now?: () => number;
  // The setup check's URL probe (null when the URL answers, else what went wrong); defaults to an HTTP GET.
  probe?: (url: string, failText?: string[]) => Promise<string | null>;
  // Starts a scout's pack guard script in the background (a detached Node process when absent) and says whether a pid still runs.
  packGuard?: import("./pack-guard").PackGuardPorts;
  // Runs a mission's `evidence_cmd` in the background for the worktree evidence check; defaults to a detached process.
  evidence?: import("./evidence").EvidencePorts;
  // Runs a follow-up slice's `accept_cmd` at the base head in the background (missions with `followup_check: on`); defaults to a detached process.
  followupCheck?: import("./followup-check").FollowupCheckPorts;
  // The local full browser suite runner (start, status posting, ready); defaults to a detached process and `gh`.
  e2e?: import("./e2e").E2ePorts;
  // Finds and removes a finished slice's wp-env Docker stacks (`defaultWpEnvPorts` when absent).
  wpEnv?: import("./wp-env").WpEnvPorts;
  // Records the factory's manager agents for telemetry (the plugin passes `noteFactoryAgents`); nothing when absent.
  noteAgents?: (root: string) => void;
  // The build gate before QA (`buildGateProblems` when absent): every problem, empty when the build may go to QA.
  buildGate?: (root: string, slice: FactorySlice) => Promise<string[]>;
  // The repo's Verify on a `ship` slice's head after the build gate (the plugin passes `realVerifyDriver`). Absent: no verify step.
  verify?: VerifyDriver;
  // The org policy: `home` holds `.orchestrator/guardrails.json`, `alert` sends one alert (`alerts.send` in the real wiring).
  // Absent: nothing is guarded.
  guardrails?: GuardrailPorts;
  // Agent Memory merge hooks (refresh, distill, captureCorrections). Absent: refresh/distill/capture are skipped while merge upkeep still runs when memory exists.
  memory?: FactoryMemoryPorts;
  agents: {
    ref(id: string): {
      refresh(): Promise<{
        agent: {
          status?: string;
          archivedAt?: string | null;
          attentionReason?: string | null;
          lastMessage?: string | null;
          labels?: Record<string, string>;
          lastUsage?: { totalCostUsd?: number } | null;
          pendingPermissions?: SeatPrompt[] | null;
          lastError?: string | null;
        };
      } | null>;
      // Answers one of the agent's permission prompts. Absent: the tick answers none and tells the manager instead.
      respondToPermission?(answer: PromptAnswer): Promise<unknown>;
    };
    // The daemon's non-archived agents, as `paseo.agents.list`: a second opinion on a dead read. Absent: two reads decide.
    list?(request: { filter: { includeArchived: boolean }; page: { limit: number } }): Promise<{ entries: { agent: { id: string; status?: string; cwd?: string; archivedAt?: string | null; labels?: Record<string, string> } }[] }>;
    create(request: Omit<Parameters<ManagerPaseo["agents"]["create"]>[0], "config"> & { prompt: string; config: AgentCreateConfig }): Promise<{ id: string }>;
  };
};

export type TickResult =
  | { kind: "idle" }
  | { kind: "waiting"; slice: string; why: string }
  | { kind: "advanced"; slice: string; phase: FactoryPhase }
  | { kind: "alive"; slice: string; agent: string }
  | { kind: "restarted"; slice: string; agent: string }
  | { kind: "fan-out"; results: TickResult[] };

// The QA seat's brief: run the checks the spec names (they're in the spec above), fill proof.md, and give a verdict where the
// loop steps write theirs, the `## Status` of `.harness/state.md` in the worktree. The tick reads the verdict once the turn ends.
const reviewLines = (statusRel: string) => [
  "Review the diff and the spec's checks. Write what you ran in the slice folder `proof.md`; add `.harness/pr-body.md` in the worktree when opening a PR.",
  `When the review is complete, set \`## Status\` in \`${statusRel}\` in the worktree to exactly \`${MARKERS.reviewDone}\` with nothing after it on that line when there are no open blocking findings. If the review cannot approve, set it to \`${MARKERS.reviewFailed}\` and list failing checks as lines below \`## Status\`. Do not write \`approved\`, \`verdict: approved\`, or other words — the factory plugin only recognizes those markers.`,
  "Use `## Review findings` checklist lines (`- [ ] blocking:` / `- [ ] non-blocking:`) per story-method; leave findings empty when clean.",
  "Do not leave the worktree dirty: do not modify tracked evidence or `.wp-env-data` unless the commit includes those changes.",
];

const qaLines = (statusRel: string) => [
  "Run the checks the spec names, and no others. Write what you ran and what it showed in `proof.md` in the slice folder.",
  `Then set \`## Status\` in \`${statusRel}\` in the worktree to \`${TEST_DONE}\` when every check passes. If any fails, set it to \`${TEST_FAILED}\` and put one failing check per line below it, with what you saw. Do not fix the code.`,
  "For each failing check that already exists on the base branch (origin/main), run it once on a clean checkout of the base (`git worktree add <temp folder> origin/main`, never your working tree) and end its failing line with `base: fail` or `base: pass`. When every failing check also fails on base, the plugin holds the slice for its setup instead of spending a round.",
  "Checks that cannot run on this host (e.g. `yarn test:php` on Windows without WSL or when PHP/Composer is missing): one line ending with `setup-skip` and a short reason — not a story failure.",
  "On Windows under PowerShell, for yarn/playwright: trust exit code and the Playwright summary only; ignore `NativeCommandError` stderr noise when exit code is 0.",
];

// A scout sent back to build by a failed test, pack check or review gets what is still open (`fix-list.md` in its slice
// folder), so the round fixes only that.
export function fixListLines(home: string): string[] {
  const file = join(home, FIX_LIST);
  const list = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (!list) return [];
  return ["This round fixes only what the last round left open. Do not re-capture or redo what is already proven:", list];
}

// Whether the slice's mission runs the full browser suite itself at ship (`e2e_full` in mission.md). `home` is the slice folder.
const fullAtShip = (home: string) => {
  const file = join(home, "..", "..", "mission.md");
  return Boolean((frontmatter(existsSync(file) ? readFileSync(file, "utf8") : "").e2e_full ?? "").trim().replace(/^off$/, ""));
};

const MAX_MISSION_PROMPT_CHARS = 1_200;
const MAX_PROJECT_PROMPT_CHARS = 800;
const MAX_DESIGN_PROMPT_CHARS = 4_000;

function trimPromptSection(text: string, maxChars: number, refPath: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}\n… (truncated; see \`${refPath}\`)`;
}

// The prompt a fresh seat agent gets: the shared instructions first (so the provider can cache them), the slice
// projection last. Refocus is the slice spec, the mission outcome, the project intent and one question.
export function seatPrompt(seat: string, slice: FactorySlice, mission: string, project: string, home: string, statusRel = ".harness/state.md"): string {
  const missionText = trimPromptSection(mission, MAX_MISSION_PROMPT_CHARS, join(home, "..", "..", "mission.md"));
  const projectText = trimPromptSection(project, MAX_PROJECT_PROMPT_CHARS, join(home, "..", "..", "..", "..", "project.md"));
  const designText = slice.design ? trimPromptSection(slice.design, MAX_DESIGN_PROMPT_CHARS, join(home, "design.md")) : "";
  return [
    `You are the ${seat} seat of a software factory. The plan is under \`${home}\`; open only your slice's files.`,
    "Do the work for the current phase and stop. If the spec looks wrong, say so in `proof.md` and stop; never edit the spec, `culture.md` or seat notes.",
    "",
    `Slice ${slice.id}, phase ${slice.state.phase}, attempt ${slice.state.attempt}.`,
    `Spec: ${slice.spec}`,
    `Mission outcome: ${missionText}`,
    `Project intent: ${projectText}`,
    ...((slice.state.kind === "scout" || slice.state.kind === "scout-fix") && seat === "builder"
      ? [
          "You coordinate factory slices: never write `agent:`, `seat:` or `worktree:` into another slice's `state.md`. Only flip `run` and `phase` and clear `held` when appropriate.",
        ]
      : []),
    ...(seat === "builder" && designText ? [`Design: ${designText}`] : []),
    ...(seat === "builder"
      ? ["Commit your work on the slice branch in the worktree before you stop, then write `build-done` in this slice's `proof.md`.", UNDO_GUARD]
      : []),
    ...(seat === "qa" ? qaLines(statusRel) : []),
    ...(seat === "reviewer" ? [...reviewLines(statusRel), ...deltaReviewLines(home)] : []),
    ...(seat === "builder" ? fixListLines(home) : []),
    ...(missionHooks(slice.mission)?.seatLines?.(slice, seat, fullAtShip(home)) ?? []),
    ...shipProvenLines(existsSync(join(home, "state.md")) ? readFileSync(join(home, "state.md"), "utf8") : "", seat, fullAtShip(home)),
    REFOCUS,
  ].join("\n");
}

// Roots with a tick in flight here: one repo's slow tick must not hold up another repo's.
const running = new Set<string>();

// Ticks from more than one plugin process (two Paseo daemons, a reload that left the old timer running) share the factory's
// files: each would start its own seat for the same slice. A lock file in the factory folder lets one tick run at a time. A
// lock whose process is gone, or that is older than an hour (a tick never takes that long), is taken over.
const TICK_LOCK = ".tick.lock";
const TICK_LOCK_MAX_MS = 60 * 60_000;

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

// The release function, or null when another live tick holds the lock. No factory folder: nothing to guard.
export function acquireTickLock(root: string, now = Date.now()): (() => void) | null {
  const dir = factoryDir(root);
  if (!existsSync(dir)) return () => undefined;
  const file = join(dir, TICK_LOCK);
  const take = () => {
    const fd = openSync(file, "wx");
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date(now).toISOString() }));
    } finally {
      closeSync(fd);
    }
  };
  try {
    take();
  } catch {
    let held: { pid?: number; at?: string } = {};
    try {
      held = JSON.parse(readFileSync(file, "utf8"));
    } catch {
    }
    const age = now - Date.parse(held.at ?? "");
    const live = typeof held.pid === "number" && pidAlive(held.pid) && Number.isFinite(age) && age < TICK_LOCK_MAX_MS;
    if (live) return null;
    try {
      rmSync(file, { force: true });
      take();
    } catch {
      return null;
    }
  }
  return () => {
    try {
      const held = JSON.parse(readFileSync(file, "utf8")) as { pid?: number };
      if (held.pid === process.pid) rmSync(file, { force: true });
    } catch {
    }
  };
}

// One factory pass: walks every runnable slice and, when its seat's agent is missing, archived, closed or in error,
// starts one fresh agent in the slice's worktree and records its id. A live agent is left alone, except that its permission
// prompts in the slice's folders are answered and the rest reported (`answerSeatPrompts`), and so is a story whose loop
// session is still live: one owner per story. Never throws on a missing factory.
export async function runFactoryTick(root: string, ports: TickPaseo): Promise<TickResult> {
  if (running.has(root)) return { kind: "idle" };
  running.add(root);
  const release = acquireTickLock(root);
  if (!release) {
    running.delete(root);
    return { kind: "idle" };
  }
  try {
    // Telemetry attributes the managers' turns from this list; a failure to write it never stops the tick.
    try {
      ports.noteAgents?.(root);
    } catch {
    }
    return await pass(root, ports);
  } finally {
    release();
    running.delete(root);
  }
}

// Moves a slice out of a phase when the files show it is done; null when the phase has no such step or its seat is still at work.
// Phases move only on evidence in the files (plus a finished turn, for the phases a seat works).
async function advanceSlice(root: string, slice: FactorySlice, ports: TickPaseo): Promise<TickResult | null> {
  if (slice.state.phase === "spec") return (await adoptStory(root, slice)) ?? leaveSpec(root, slice, ports);
  if (slice.state.phase === "design") return leaveDesign(root, slice, ports);
  if (["build", "test", "review"].includes(slice.state.phase)) {
    await retryRoundNudge(slice, ports);
    const capped = await sliceCostCap(root, slice, ports);
    if (capped) return capped;
  }
  if (slice.state.phase === "build") return leaveBuild(root, slice, ports, buildContext(slice));
  if (slice.state.phase === "test") return leaveTest(root, slice, ports, buildContext(slice));
  if (slice.state.phase === "review") return leaveReview(root, slice, ports, buildContext(slice));
  if (slice.state.phase === "ship") return leaveShip(root, slice, ports, buildContext(slice));
  return null;
}

// `design` is the design seat's: a written design.md plus a finished turn is the evidence. Null while design.md is empty
// or the seat is mid-turn, so the pass falls through to seat supervision (which starts a seat or leaves a live one).
async function leaveDesign(root: string, slice: FactorySlice, ports: TickPaseo): Promise<TickResult | null> {
  const { id, mission, state } = slice;
  if (!slice.design) return null;
  if (state.agent) {
    const status = (await ports.agents.ref(state.agent).refresh())?.agent.status;
    if (status === "running" || status === "initializing") return null;
  }
  writeSliceState(root, mission, id, { phase: "build", seat: null, agent: null });
  return { kind: "advanced", slice: id, phase: "build" };
}

// The story context a slice's loop steps run with. The body is the spec, then the design when the slice has one, so the
// builder's Plan sees both. Build steps (cycle 5) pass this to `launchStep`.
export function buildContext(slice: FactorySlice): StoryContext {
  // A named story's own id and title name the sessions, as the loop's do; the branch still comes from the slice id.
  const meta = slice.state.story && existsSync(slice.state.story) ? frontmatter(readFileSync(slice.state.story, "utf8")) : {};
  return {
    id: meta.id || slice.id,
    title: meta.title || slice.id,
    body: slice.design ? `${slice.spec}\n\n## Design\n\n${slice.design}` : slice.spec,
    ticketKey: null,
    ticketUrl: null,
    storyFile: slice.state.story || null,
    storiesDir: null,
    phaseLabel: null,
    phaseTitle: null,
    architectureFile: null,
    initiativeTitle: null,
    initiativeFile: null,
    branch: branchName({ title: slice.id }),
    base: "origin/main",
  };
}

const PHASE_RANK: Record<FactoryPhase, number> = { spec: 0, design: 1, build: 2, test: 3, review: 4, ship: 5, done: 6 };

// A slice that names a story already in flight skips the spec handoff: the story's step says which phase it is in. Plan,
// diagnose and implement are `build`, review is `review`, an open PR is `ship` (the slice's own `pr` wins over the story's).
// Null when the story is missing or has no step yet, so the normal spec handling runs.
function adoptStory(root: string, slice: FactorySlice): TickResult | null {
  const { id, mission, state } = slice;
  if (!state.story || !existsSync(state.story)) return null;
  const meta = frontmatter(readFileSync(state.story, "utf8"));
  if (!meta.step) return null;
  const phase: FactoryPhase | null =
    meta.status === "pr-open" || meta.step === "pr-open" ? "ship" : meta.step === "review" ? "review" : ["plan", "diagnose", "implement"].includes(meta.step) ? "build" : null;
  if (!phase) return null;
  // A manager or human may advance phase in state.md ahead of the story step; never adopt backward.
  if (PHASE_RANK[state.phase] > PHASE_RANK[phase]) return null;
  // The story's live agent becomes the slice's, so the tick reads that agent's turn end instead of starting another.
  const seat = phase === "review" ? "reviewer" : "builder";
  writeSliceState(root, mission, id, { phase, ...(meta.agent ? { seat, agent: meta.agent } : {}), ...(phase === "ship" && !state.pr && meta.pr ? { pr: meta.pr } : {}), ...(!state.workspace && meta.workspace ? { workspace: meta.workspace } : {}) });
  if (state.worktree && !meta.worktree) writeFrontmatter(state.story, { worktree: state.worktree });
  return { kind: "advanced", slice: id, phase };
}

// `spec` is the manager's: a written spec.md is the evidence. The slice gets a worktree and a story file first (each saved
// as it's made, so a failed pass resumes), then goes to design when its state says so, else to build.
async function leaveSpec(root: string, slice: FactorySlice, ports: TickPaseo): Promise<TickResult> {
  const { id, mission, state } = slice;
  if (!slice.spec) return { kind: "waiting", slice: id, why: "its spec is empty" };
  // A follow-up or split slice whose acceptance already holds at the base head closes here, before a workspace or seat (`followup_check: on`).
  const met = await followupCheckGate(root, slice, ports);
  if (met) return met;
  const names = buildContext(slice);
  const workspaceTitle = (names.title === names.id ? `${MARK} ${names.id}` : `${MARK} ${names.id} — ${names.title}`).slice(0, 60);
  const ensured = await ensureSliceWorkspace(root, slice, ports.host, workspaceTitle);
  if (!ensured.ok) {
    const repo = resolveSliceRepo(root, slice);
    if (!repo.ok) {
      return block(
        root,
        slice,
        ports,
        `its repo cannot be used, so no workspace was made: ${repo.error}`,
        "Fix `repo` (an absolute or ~ path to a git repo) and clear `ready` in its state.md.",
      );
    }
    return { kind: "waiting", slice: id, why: ensured.error };
  }
  const { worktree, workspace } = ensured;
  if (ensured.mode !== "unchanged" || state.worktree !== worktree || state.workspace !== workspace) {
    writeSliceState(root, mission, id, { worktree, workspace });
  }
  const hooks = missionHooks(mission);
  if (hooks?.setupWorktree) {
    try {
      const missionRepo = resolveSliceRepo(root, slice);
      const isolated = sliceHarness(root, { ...slice, state: { ...slice.state, worktree } }).isolated;
      const made = ensured.mode !== "unchanged";
      hooks.setupWorktree({ root, slice, worktree, isolated, source: missionRepo.ok ? missionRepo.path : undefined, deps: made, maxFixes: made });
    } catch {
      return { kind: "waiting", slice: id, why: `worktree setup (${hooks.setupWhat}) failed or is still running` };
    }
  }
  if (!state.story || !existsSync(state.story)) {
    const story = sliceHarness(root, { ...slice, state: { ...slice.state, worktree } }).story;
    mkdirSync(dirname(story), { recursive: true });
    writeFileSync(story, `---\ntitle: ${id}\nstatus: todo\nworktree: ${worktree}\n${workspace ? `workspace: ${workspace}\n` : ""}---\n\n${slice.spec}\n`);
    writeSliceState(root, mission, id, { story });
  } else {
    // Build steps write <worktree>/.harness/state.md even when the story file lives elsewhere.
    mkdirSync(join(worktree, ".harness"), { recursive: true });
    // A story the manager named carries the worktree too, or the context watch and resume can't find its state, and the workspace.
    const meta = frontmatter(readFileSync(state.story, "utf8"));
    const missing = { ...(meta.worktree ? {} : { worktree }), ...(!meta.workspace && workspace ? { workspace } : {}) };
    if (Object.keys(missing).length) writeFrontmatter(state.story, missing);
  }
  const phase = state.design ? "design" : "build";
  writeSliceState(root, mission, id, { phase });
  return { kind: "advanced", slice: id, phase };
}

const providerOf = (config: AgentCreateConfig) => config.provider.split("/")[0];

// The configs a seat is created on, in order: its own (its file's profile, else its role's tier), then fallbacks. A run
// stays on one provider, so once the seat's profile (else the runner's) names one, the fallbacks are that provider's only: a
// Cursor seat never lands on Claude. Slices in another repo stay on Cursor. This repo's slices run on Claude only (Den,
// 2026-12-28), like its loop steps: a seat file naming another provider's profile (the seat files also serve other repos'
// slices) is skipped for the role's Claude tier, and MANAGER_MODELS backs it.
async function seatConfigs(
  seat: FactorySeat | undefined,
  role: string,
  factoryHome: string,
  worktree: string,
  ports: TickPaseo,
): Promise<AgentCreateConfig[]> {
  const sliceRoot = sliceRepoRoot(worktree, factoryHome);
  const orchestratorSlice = isOrchestratorRepo(sliceRoot);
  const productDefaults = usesProductPlanReviewDefaults(sliceRoot);
  if (!ports.profiles) return orchestratorSlice ? [...MANAGER_MODELS] : [...REPO_SEAT_MODELS];
  try {
    const { list, runnerProfileId } = await ports.profiles();
    if (orchestratorSlice) {
      const claude = list.filter((profile) => profile.provider === "claude");
      const profile =
        (seat?.profile ? pickProfile(claude, seat.profile) : null) ?? profileForTier(claude, role === "reviewer" ? "deep" : "fast", "claude");
      return [...(profile ? [materializeProfile(profile)] : []), ...MANAGER_MODELS];
    }
    const profile = seatProfile(seat, role, list, runnerProfileId, false, productDefaults);
    const own = profile ? [materializeProfile(profile)] : [];
    const provider = profile?.provider ?? "cursor";
    const fallbacks = profile ? REPO_SEAT_FALLBACKS : REPO_SEAT_MODELS;
    return [...own, ...fallbacks.filter((config) => providerOf(config) === provider)];
  } catch {
    return orchestratorSlice ? [...MANAGER_MODELS] : [...REPO_SEAT_MODELS];
  }
}

// A seat's model on a mission that pins its models, read from the mission's pipeline.json; the daemon's profiles only add
// mode and features, so a failed profile read still resolves the model.
export async function pinnedSeatModel(root: string, mission: string, role: string, ports: Pick<TickPaseo, "profiles">) {
  const list = ports.profiles ? await ports.profiles().then(({ list }) => list).catch(() => [] as AgentProfile[]) : [];
  return missionSeatModel(root, mission, role, list);
}

// One pass over every runnable slice, one after another so the seat file and the slice files never get two writers.
// Each slice has its own try: one slice's failure doesn't stop the others, and once all have run a lone error is rethrown as is, several as one AggregateError.
async function pass(root: string, ports: TickPaseo): Promise<TickResult> {
  const results: TickResult[] = [];
  const failures: unknown[] = [];
  try {
    await noteHeld(root, ports);
  } catch (error) {
    failures.push(error);
  }
  await noteMerged(root, ports, results);
  try {
    await closeSlices(root, ports);
  } catch (error) {
    failures.push(error);
  }
  // After the close pass: a finished slice whose workspace is archived no longer needs its WordPress containers and volumes.
  try {
    await cleanFinishedWpEnvs(root, ports.wpEnv);
  } catch (error) {
    failures.push(error);
  }
  try {
    await runRequestedSweep(root, ports);
  } catch (error) {
    failures.push(error);
  }
  // The nightly full browser suite on each mission repo's checkout (missions with `e2e_nightly`).
  for (const mission of readFactory(root).missions) {
    try {
      await nightlySuite(root, mission.id, expandHome(mission.repo), ports);
    } catch (error) {
      failures.push(error);
    }
  }
  // A slice whose workspace is closed or archived starts no more seats: they would run in a checkout that is gone.
  for (const slice of factoryTick(root).filter((item) => !item.state.close && !item.state.archived)) {
    try {
      results.push(await passSlice(root, slice, ports));
      if (slice.state.tick_error) writeSliceState(root, slice.mission, slice.id, { tick_error: null });
    } catch (error) {
      await noteSliceError(root, slice, ports, error, results);
    }
  }
  // The digest is the last thing a pass writes, in its own try so a failing slice still leaves it current.
  try {
    writeDigest(root);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, failures.map(String).join("; "));
  if (results.length === 0) return { kind: "idle" };
  return results.length === 1 ? results[0] : { kind: "fan-out", results };
}

// A slice's thrown error is the slice's own trouble, not the pass's: it is recorded (`tick_error`, first line trimmed) and the
// manager hears once. The same error on the next pass blocks the slice, so it leaves the runnable set and the pass stops
// failing on it. Clearing `ready` starts fresh. A steer that fails is dropped: the record is what decides the next pass.
async function noteSliceError(root: string, slice: FactorySlice, ports: TickPaseo, error: unknown, results: TickResult[]) {
  const text = error instanceof Error ? error.message : String(error);
  const message = (text.split("\n")[0] ?? "").trim().slice(0, 200) || "unknown error";
  if (slice.state.tick_error === message) {
    writeSliceState(root, slice.mission, slice.id, { tick_error: null });
    results.push(await block(root, slice, ports, `its tick failed twice with the same error: ${message}`, undefined, false).catch(() => ({ kind: "waiting" as const, slice: slice.id, why: message })));
    return;
  }
  writeSliceState(root, slice.mission, slice.id, { tick_error: message });
  await Promise.resolve()
    .then(() => ports.steer?.(`Slice ${slice.id} hit an error on its tick: ${message}. It is tried again next pass; the same error twice blocks it.`, slice.mission))
    .catch(() => undefined);
}

// A slice held by a blocked or unknown dependency would wait in silence: the manager hears once per cause, and `held` in
// state.md remembers it across passes and restarts. It clears when the cause goes away, so a later cause steers again.
// `held` is saved only when the steer was delivered (the round 3 nudge's rule): no steer, a `false` or a throw leaves it
// unchanged, so the next pass tries again.
async function noteHeld(root: string, ports: TickPaseo) {
  const { steer } = ports;
  for (const mission of readFactory(root).missions) {
    for (const slice of mission.slices) {
      const cause = heldBy(slice, mission);
      if ((cause ?? "") === slice.state.held) continue;
      if (cause) {
        const line = `Slice ${slice.id} can't start: ${cause}.`;
        const delivered = steer && (await Promise.resolve().then(() => steer(line, mission.id)).catch(() => false)) !== false;
        if (!delivered) continue;
      }
      writeSliceState(root, mission.id, slice.id, { held: cause });
    }
  }
}

// A ship slice at `ready: ci` is out of the runnable set, so nothing else would see its PR merge. Each pass reads the PR of
// every slice in `mergeWatch`: merged is recorded on the slice (`merged`) and its story (`status: merged`, `merged_at`) and
// the manager hears once, which also takes the slice out of the watch. Open changes nothing; closed unmerged blocks the slice.
// A slice whose worktree is gone (removed after the merge, or archived) is read from the repo root, which `gh pr view` needs
// only for the repo. Each slice has its own try: one slice's failure warns and is tried again next pass, and the others still run.
async function noteMerged(root: string, ports: TickPaseo, results: TickResult[] = []) {
  for (const slice of mergeWatch(readFactory(root))) {
    try {
      const { state } = slice;
      const cwd = state.worktree && existsSync(state.worktree) ? state.worktree : sliceRepoFolder(root, slice);
      const pr = await (ports.prStatus ?? prStatus)(cwd, state.pr);
      const merged = await noteMergedSlice(root, slice, ports, cwd, pr);
      if (merged) continue;
      if (!slice.state.worktree || !existsSync(slice.state.worktree)) continue;
      const watched = await leaveShip(root, slice, ports, buildContext(slice), pr);
      if (watched) results.push(watched);
    } catch (error) {
      console.warn(`Slice ${slice.id}: could not check its merge: ${String(error)}`);
    }
  }
}

async function noteMergedSlice(root: string, slice: FactorySlice, ports: TickPaseo, cwd: string, pr: PrStatus | null): Promise<boolean> {
  const { id, mission, state } = slice;
  if (pr?.state === "closed") {
    await block(root, slice, ports, `PR #${pr.number} was closed without merging.`);
    return true;
  }
  if (pr?.state !== "merged") return false;
  const key = sliceTicket(slice);
  let closed = false;
  if (key && ports.closeTicket && (await ports.closeOnMerge?.(cwd))) {
    // A failed close leaves the slice in the watch, so the next pass tries again.
    const result = await ports.closeTicket(key).catch((error: unknown) => ({ ok: false, error: String(error) }));
    if (!result.ok) {
      console.warn(`Slice ${id}: could not close ${key}: ${result.error}`);
      return true;
    }
    closed = true;
  }
  const mergedAt = pr.mergedAt ?? new Date().toISOString();
  writeSliceState(root, mission, id, { merged: mergedAt });
  if (state.story && existsSync(state.story)) {
    writeFrontmatter(state.story, {
      status: "merged",
      merged_at: mergedAt,
      ...(pr.mergeCommit ? { merge_commit: pr.mergeCommit } : {}),
    });
  }
  // Memory upkeep, variance, auto-tuner and correction capture, then routing rollback and promotion, run before `closeSlices` archives the worktree.
  await onFactorySliceMerged(root, slice, ports, pr, mergedAt);
  await routeAtMerge(root, slice, ports);
  await subtractionAtMerge(root, slice, ports, pr.mergeCommit);
  // The merge is already recorded: a steer that throws must not undo it or stop the pass.
  await Promise.resolve()
    .then(() => ports.steer?.(`Slice ${id} merged: PR ${pr.url} is on the base branch.${closed ? ` ${key} closed.` : ""}`, mission))
    .catch(() => undefined);
  return true;
}

// At a merge: the slice's net source lines are recorded, then the mission's subtraction gate runs; over the repo's
// `subtractLine` it files one subtraction slice and the manager hears once. Each step has its own try: the merge is
// already recorded, so a failure only warns.
async function subtractionAtMerge(root: string, slice: FactorySlice, ports: TickPaseo, mergeCommit?: string) {
  try {
    recordSliceNetLines(root, slice, mergeCommit);
  } catch (error) {
    console.warn(`Slice ${slice.id}: net lines failed at merge: ${String(error)}`);
  }
  try {
    const line = factorySubtractLine(sliceRepoFolder(root, slice));
    if (gateFactorySubtraction(root, slice.mission, line) !== "filed") return;
    await Promise.resolve()
      .then(() => ports.steer?.(`Subtraction gate filed a subtraction slice in mission ${slice.mission}: its net source lines passed ${line}. Its later slices wait until it merges.`, slice.mission))
      .catch(() => undefined);
  } catch (error) {
    console.warn(`Slice ${slice.id}: subtraction gate failed at merge: ${String(error)}`);
  }
}

// At the merge of an Orchestrator slice: a promotion that came out worse goes back, then a step whose trials won moves to the
// trialled profile (the loop's own passes, over the repo's merged stories). `seat_route_ladder: off` skips both. The merge
// is already recorded: a failure only warns.
async function routeAtMerge(root: string, slice: FactorySlice, ports: TickPaseo) {
  try {
    const repo = sliceRepoFolder(root, slice);
    if (!ports.host || !isOrchestratorRepo(repo) || !readFactory(root).manager.seatRoute.ladder) return;
    const init = { root: repo, slug: slice.mission, dir: join(repo, ".harness", "initiatives", slice.mission) };
    const file = { id: slice.id } as StoryFile;
    const rows = ports.cost ? ports.cost.rows : () => fileSource().telemetry();
    await rollbackPromotions(rows, init, file, ports.host);
    await promoteRoutes(init, file, ports.host);
  } catch (error) {
    console.warn(`Slice ${slice.id}: model routing at merge failed: ${String(error)}`);
  }
}

const SEAT_STEPS: Record<string, string> = { design: "Design", qa: "Test" };

// Design and QA seats are titled like the loop's steps, from the named story's id and title.
function seatTitle(seat: string, slice: FactorySlice): string {
  const step = SEAT_STEPS[seat];
  if (!step) return `${seat}: ${slice.id}`;
  const { id, title } = buildContext(slice);
  return `${MARK} ${id} · ${step} — ${title}`.slice(0, 60);
}

// A QA seat idle with no verdict: one message telling it where the verdict goes (once per agent, `qa_nudged`), then it waits
// for the stall timeout. Null when the agent is really gone, so the caller replaces it.
async function nudgeIdleQa(root: string, slice: FactorySlice, ports: TickPaseo, agentId: string): Promise<TickResult | null> {
  if (await confirmDead(ports.agents, agentId, (await ports.agents.ref(agentId).refresh())?.agent)) return null;
  const stateFile = join(sliceDir(root, slice.mission, slice.id), "state.md");
  const fields = frontmatter(readFileSync(stateFile, "utf8"));
  if (fields.qa_nudged !== agentId && ports.send) {
    const statusRel = sliceHarness(root, slice).stateRel;
    const ask = `Your turn ended with no verdict. Set \`## Status\` in \`${statusRel}\` in the worktree to \`${TEST_DONE}\`, or \`${TEST_FAILED}\` with one failing check per line below it, then stop.`;
    await ports.send(agentId, ask).catch(() => undefined);
    writeFrontmatter(stateFile, { qa_nudged: agentId });
  }
  return { kind: "waiting", slice: slice.id, why: `its QA seat ${agentId} is idle with no verdict; it is not replaced before ${STALL_MINUTES} idle minutes` };
}

async function passSlice(root: string, started: FactorySlice, ports: TickPaseo): Promise<TickResult> {
  let slice = readSlice(root, started.mission, started.id);
  // A stuck slice waits even at `run: on` until the human writes `resolve: retry`; a slice the manager put back after
  // its last allowed round (cleared `ready`) stops here instead of starting another.
  const held = await stuckHoldGate(root, slice, ports);
  if (held) return held;
  slice = readSlice(root, slice.mission, slice.id);
  const outage = infraHoldGate(root, slice, (ports.now ?? Date.now)());
  if (outage) return outage;
  if (["design", "build", "test", "review"].includes(slice.state.phase)) {
    // Behavior only a person can perform goes to the human before any agent seat starts.
    const capture = await humanCaptureGate(root, slice, ports);
    if (capture) return capture;
  }
  if (["build", "test", "review"].includes(slice.state.phase)) {
    const capped = await roundCapGate(root, slice, ports);
    if (capped) return capped;
  }
  const oversized = (await missionHooks(slice.mission)?.proofGuard?.(root, slice, ports)) ?? null;
  if (oversized) return oversized;
  const moved = await advanceSlice(root, slice, ports);
  if (moved) return moved;
  const seat = SEATS[slice.state.phase];
  if (!seat) return { kind: "waiting", slice: slice.id, why: `${slice.state.phase} is the manager's` };
  let { state } = slice;
  if (!state.worktree || !existsSync(state.worktree)) return { kind: "waiting", slice: slice.id, why: "its worktree is missing" };

  const now = ports.now ?? (() => Date.now());
  // Set when the seat below replaces an agent that stopped: the new one is a restart, not a new round.
  let replaced = false;
  // Set when that agent failed on the provider or network: the new seat is an infra retry, which spends no attempt or restart.
  let infraStart = false;
  if (state.agent) {
    const session = (await ports.agents.ref(state.agent).refresh())?.agent;
    touchIdleSince(root, slice, now, session);
    const timedOut = stallTimedOut(slice, now);
    const stale = await sliceAgentStale(slice, seat, state.agent, session, ports.agents);
    if (stale || timedOut) {
      if (timedOut) logStall(root, slice, `seat idle ${STALL_MINUTES}+ minutes without a phase change`);
      if (slice.state.phase === "build") {
        const finished = await finishBuildSeat(root, slice, ports, buildContext(slice), session);
        if (finished) return finished;
        const proven = await finishFromEvidence(root, slice, ports, buildContext(slice), session);
        if (proven) return proven;
        const misplaced = seatLabelMismatch(slice, seat, session);
        if (!misplaced && !timedOut && seatTurnIdle(session)) {
          const empty = await stallEmptyBuild(root, slice, ports, state.agent);
          if (empty) return empty;
        }
      }
      // A QA seat whose turn ended with no verdict still owns the phase: it gets one nudge and the stall timeout before it is
      // replaced. Replacing it on the next pass started a second and third Test seat in minutes, each spending an attempt.
      if (slice.state.phase === "test" && seat === "qa" && !timedOut && seatTurnIdle(session) && !seatLabelMismatch(slice, seat, session)) {
        const waiting = await nudgeIdleQa(root, slice, ports, state.agent);
        if (waiting) return waiting;
      }
      const infra = await infraRetry(root, slice, state.agent, session, ports, now());
      if (infra?.kind === "done") return infra.result;
      infraStart = infra?.kind === "replace";
      const prior = state.agent;
      retireAgent(root, slice, prior);
      writeSliceState(root, slice.mission, slice.id, { agent: null, seat: null, idle_since: null });
      if (prior && state.story && existsSync(state.story)) {
        const storyMeta = frontmatter(readFileSync(state.story, "utf8"));
        if (storyMeta.agent === prior) writeFrontmatter(state.story, { agent: null });
      }
      if (slice.state.phase === "test" && seat === "qa" && prior) await missionHooks(slice.mission)?.onQaTurnEnded?.(root, slice, ports);
      slice = { ...slice, state: { ...slice.state, agent: "", seat: "" } };
      state = slice.state;
      replaced = true;
    } else if (!(await confirmDead(ports.agents, state.agent, session))) {
      const ref = ports.agents.ref(state.agent);
      const respondToPermission = ref.respondToPermission;
      await answerSeatPrompts(root, slice, session, {
        respond: respondToPermission && ((answer) => respondToPermission.call(ref, answer)),
        steer: ports.steer,
        now: ports.now,
      });
      return { kind: "alive", slice: slice.id, agent: state.agent };
    }
  }
  // A story the loop's own step session still runs isn't ours yet.
  // Test is the QA seat's, so the builder's finished step session is no loop owner there.
  if (slice.state.phase !== "test" && state.story && existsSync(state.story)) {
    const meta = frontmatter(readFileSync(state.story, "utf8"));
    if (meta.agent && meta.agent !== state.agent && LOOP_STEPS.has(meta.status ?? "")) {
      const loop = (await ports.agents.ref(meta.agent).refresh())?.agent;
      if (!(await confirmDead(ports.agents, meta.agent, loop))) return { kind: "waiting", slice: slice.id, why: "the initiative loop still supervises its story" };
    }
  }

  const seatBlocked = factorySeatBlocked(root, slice);
  if (seatBlocked) return { kind: "waiting", slice: slice.id, why: seatBlocked };
  // At most one seat per slice, phase and round: a live seat the daemon lists for it (running, or idle between turns) that
  // the state lost track of, or that another tick started, is adopted instead of starting another.
  const round = (state.story && existsSync(state.story) ? frontmatter(readFileSync(state.story, "utf8")).round : "") || "1";
  const adopt = await listedSeatAgent(root, slice, ports, { seat, phase: slice.state.phase, round, idle: true });
  if (adopt) {
    writeSliceState(root, slice.mission, slice.id, { seat, agent: adopt, idle_since: null });
    return { kind: "alive", slice: slice.id, agent: adopt };
  }

  const missionGate = await missionHooks(slice.mission)?.startGate?.(root, slice, seat, ports);
  if (missionGate) return missionGate;
  const seatHooks = missionHooks(slice.mission);
  if (seatHooks?.setupWorktree && slice.state.worktree) {
    try {
      const missionRepo = resolveSliceRepo(root, slice);
      seatHooks.setupWorktree({
        root,
        slice,
        worktree: slice.state.worktree,
        isolated: sliceHarness(root, slice).isolated,
        source: missionRepo.ok ? missionRepo.path : undefined,
        deps: slice.state.phase === "build" && seat === "builder",
        maxFixes: true,
      });
    } catch {
      return { kind: "waiting", slice: slice.id, why: `worktree setup (${seatHooks.setupWhat}) failed` };
    }
  }
  // A broken preview site or browser port is the setup's problem: no seat starts and no round is spent on it.
  const setup = await setupGate(root, slice, ports);
  if (setup) return setup;
  // A full browser suite run holds the shared preview site and its post: a build or test seat's browser tests would collide.
  if (slice.state.phase === "build" || slice.state.phase === "test") {
    const busy = e2eBusyFor(root, slice, ports.e2e);
    if (busy) return { kind: "waiting", slice: slice.id, why: busy };
  }
  if (replaced && !infraStart) {
    const stuck = await noteRespawn(root, slice, ports);
    if (stuck) return stuck;
  }

  const factory = readFactory(root);
  const mission = factory.missions.find((item) => item.id === slice.mission);
  const statusRel = slice.state.worktree && existsSync(slice.state.worktree) ? sliceHarness(root, slice).stateRel : undefined;
  const prompt = seatPrompt(seat, slice, mission?.outcome ?? "", factory.project, sliceDir(root, slice.mission, slice.id), statusRel);
  const spend = sliceSpendKey(slice);
  let failure: unknown;
  // A mission that pins its models starts the seat on its pipeline.json model only, with no fallbacks.
  const pinned = missionModelsApply(slice.mission) ? await pinnedSeatModel(root, slice.mission, seat, ports) : null;
  if (pinned && "refused" in pinned) {
    console.warn(`orchestrator: refused to start ${slice.mission} ${seat} seat on slice ${slice.id}: ${pinned.refused}`);
    return { kind: "waiting", slice: slice.id, why: `model refused: ${pinned.refused}` };
  }
  const configs = pinned ? [pinned.config] : await seatConfigs(factory.seats.find((item) => item.role === seat), seat, root, state.worktree, ports);
  if (!configs.length) return { kind: "waiting", slice: slice.id, why: `no model of its provider is set for the ${seat} seat` };
  // The head the seat starts on: its verdict is checked against the branch head before the slice moves on it.
  await noteSeatStart(root, slice, seat);
  for (const config of configs) {
    try {
      const { id } = await startSeat(slice, ports, {
        config,
        prompt,
        title: seatTitle(seat, slice),
        labels: {
          kind: "factory-seat",
          seat,
          slice: slice.id,
          mission: slice.mission,
          "factory-slice": slice.id,
          "factory-mission": slice.mission,
          "factory-phase": slice.state.phase,
          "loop-round": round,
          "loop-initiative": spend.initiative,
          "loop-story": spend.story,
          ...(spend.phase ? { "loop-phase": spend.phase } : {}),
        },
      });
      // A prompt the old seat waited on went with it.
      writeSliceState(root, slice.mission, slice.id, { seat, agent: id, attempt: infraStart ? state.attempt : state.attempt + 1, prompt: null, prompt_what: null, prompt_since: null, prompt_steered: null });
      if (seat === "qa") missionHooks(slice.mission)?.noteQaSpawn?.(root, slice);
      const seatFile = join(factoryDir(root), "seats", `${seat}.md`);
      if (existsSync(seatFile)) writeFrontmatter(seatFile, { agent: id });
      return { kind: "restarted", slice: slice.id, agent: id };
    } catch (error) {
      // The policy refused this provider: block the slice instead of trying the next fallback.
      if (error instanceof GuardrailRefusal) return blockSliceOnGuardrail(root, slice, ports, error.violation);
      failure = error;
    }
  }
  throw failure;
}

const line = (slice: FactorySlice, why = "") => `- ${slice.mission}/${slice.id}: phase ${slice.state.phase}${why ? `, ${why}` : ""}`;
const section = (title: string, lines: string[]) => [`## ${title}`, ...(lines.length ? lines : ["(none)"]), ""];
// A closed, archived or done slice is finished: it neither runs nor waits on anyone, whatever leftover `ready` or `steered`
// its state.md still shows. A done slice whose PR still waits on a merge is the one exception.
const finished = (slice: FactorySlice, waiting: Set<FactorySlice>) =>
  slice.state.close || slice.state.archived || (slice.state.phase === "done" && !waiting.has(slice));

// The factory in a few lines for someone who only wants to know what runs, what is stuck and what waits on them: the project
// intent, then Running, Blocked and Needs you. It uses no model, no Paseo and no clock, so the same files give the same bytes.
// `alerts` are extra Needs you lines that aren't about one slice (a manager with no model).
export function renderDigest(factory: Factory, alerts: string[] = []): string {
  const waiting = new Set(mergeWatch(factory));
  const slices = factory.missions.flatMap((mission) => mission.slices.map((slice) => ({ slice, mission }))).filter(({ slice }) => !slice.state.external && !finished(slice, waiting));
  const external = factory.missions.flatMap((mission) => mission.slices.filter((slice) => slice.state.external).map((slice) => `- ${mission.id}/${slice.id}: external`));
  const blocked: string[] = [];
  const blockedSlices = new Set<FactorySlice>();
  for (const { slice, mission } of slices) {
    const cause =
      slice.state.ready === "blocked"
        ? "blocked"
        : slice.state.setup_hold
          ? `waiting on its setup: ${slice.state.setup_hold}`
          : heldBy(slice, mission);
    if (!cause) continue;
    blocked.push(line(slice, cause));
    blockedSlices.add(slice);
  }
  const needsWhy = (slice: FactorySlice) => {
    // A stuck slice waits on the supervisor or you (`resolve` in its state.md), whatever else it shows.
    if (slice.state.hold === "stuck") return `stuck${slice.state.stuck_reason ? ` (${slice.state.stuck_reason})` : ""}: see stuck.md`;
    if (slice.state.ready === "review") return "review is clean";
    if (waiting.has(slice)) return `PR ${slice.state.pr} waits on your merge`;
    // `steered: plan` is not cleared on approve, so an approved plan (`plan_approved` or `approve: plan`) no longer waits on you.
    const planApproved = slice.state.plan_approved === "on" || slice.state.approve === "plan";
    if (!planApproved && (slice.state.steered === "plan" || slice.state.steered.startsWith("plan@"))) return "plan awaits your approval";
    if (slice.state.prompt) return `${slice.state.prompt_steered === "stalled" ? "stalled on" : "waits on"} a permission prompt since ${slice.state.prompt_since}: ${slice.state.prompt_what}`;
    if (slice.state.stall) return slice.state.stall;
    return "";
  };
  const live = new Set(slices.map(({ slice }) => slice));
  const running = runnableSlices(factory)
    .filter((slice) => live.has(slice) && !blockedSlices.has(slice) && !needsWhy(slice))
    .map((slice) => line(slice));
  const needs = [...alerts, ...slices.flatMap(({ slice }) => (needsWhy(slice) ? [line(slice, needsWhy(slice))] : []))];
  return [`Project: ${factory.project}`, "", ...section("Running", running), ...section("Blocked", blocked), ...section("Needs you", needs), ...(external.length ? section("External", external) : [])].join("\n");
}

// Writes `.harness/factory/digest.md` from the factory's files, only when the content changed. A repo with no factory gets no file.
export function writeDigest(root: string): void {
  const factory = readFactory(root);
  if (!factory.project && factory.missions.length === 0) return;
  const file = join(factoryDir(root), "digest.md");
  const text = renderDigest(factory, managerAlerts(root, factory));
  if (existsSync(file) && readFileSync(file, "utf8") === text) return;
  writeFileSync(file, text);
}

// One Needs you line per manager that couldn't be created for want of a model, for missions with a slice still open:
// a mission with its own `manager:` gets its own line, the missions sharing manager.md's one line between them.
export function managerAlerts(root: string, factory: Factory = readFactory(root)): string[] {
  const waiting = new Set(mergeWatch(factory));
  const open = factory.missions.filter((mission) => mission.slices.some((slice) => !slice.state.external && !finished(slice, waiting)));
  const missing = open.filter((mission) => !managerModelsFor(root, mission.id, factory).length);
  const own = missing.filter((mission) => mission.manager.trim());
  const shared = missing.length > own.length ? [`- manager.md: ${missingManagerModel()}`] : [];
  return [...shared, ...own.map((mission) => `- ${mission.id}: ${missingManagerModel(mission.id)}`)];
}
