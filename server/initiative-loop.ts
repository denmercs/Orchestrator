import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { namedStories } from "./factory-layout";
import type { AgentCreateConfig } from "../shared/agent-runner";
import type { LoopConfig } from "../shared/initiative-loop";
import type { Phase, SkillSource } from "../shared/pipeline";
import { writeFrontmatter } from "./harness-layout";
import { RESTART_LINE } from "./story-steps";
import type { LoopHost } from "../shared/loop-host";
import type { ManagerPush } from "./manager-push";
import type { LoopTree } from "../shared/loop-tree";
import type { LoopStep } from "../shared/story-method";
import type { VerifyDriver } from "./verify-gate";
import { createContext, type LoopContext } from "./initiative-loop/context";
import { turnEndMethods } from "./initiative-loop/turn-end";
import { sweep, supervisionMethods } from "./initiative-loop/supervision";
import type { Initiative, ReadCost } from "./initiative-loop/common";
import { prMethods } from "./initiative-loop/pr";
import { controlMethods } from "./initiative-loop/controls";
import { refreshLimits, stepAgentConfig } from "./initiative-loop/steps";
import { register, initiativeAt } from "./initiative-loop/registry";
import { captureCorrections as capture } from "./correction-capture";
import { haikuClassifier, haikuMatcher } from "./correction-classifier";
import { analyze } from "./repo-analyzer";
import { defaultAsk, askModel } from "./ask";
import { distillUnverified } from "./memory-distill";

// A repo with no memory is analyzed once (capped at $3) before its first step.
export const realSeedMemory: NonNullable<LoopContext["seedMemory"]> = (root) => analyze(root, { costCap: 3 }).then(() => undefined);

// A merge re-seeds the code-derived notes from the story's worktree: no model, no corrections pass, nothing deleted.
export const realRefreshMemory: NonNullable<LoopContext["refreshMemory"]> = (root, worktree) =>
  analyze(worktree, { memoryRoot: root, costCap: 0, corrections: false, keepRemoved: true });

export const realCaptureCorrections: NonNullable<LoopContext["captureCorrections"]> = (input) =>
  capture({
    ...input,
    classify: haikuClassifier(),
    match: haikuMatcher(),
    git: (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
    log: (line) => console.warn("orchestrator: correction capture:", line),
  });

// The most one merge's rewrite pass may spend, in dollars.
const DISTILL_COST_CAP = 1;

export const realDistillMemory: NonNullable<LoopContext["distillMemory"]> = (input) =>
  distillUnverified({ ...input, ask: defaultAsk(), model: askModel(), costCap: DISTILL_COST_CAP }).then((result) => {
    input.log(`spent $${result.spentUsd.toFixed(4)}`);
    return result.changed;
  });

// The initiative loop, driven by Paseo events rather than a long-running process:
//   Start            marks the initiative loop: on and starts every ready story of its active phase.
//   agent.turn_ended reads the step's marker in the story worktree's .harness/state.md and starts the
//                    next step in a fresh agent: Plan → Implement (one agent per cycle, committed by the
//                    plugin) → Review → the plugin pushes and opens the PR itself.
//   the 30-second tick watches each open PR: a failing check starts a Fix CI agent, a merge marks the
//                    story merged, archives its workspace and starts the next ready story.
//   supervision      keeps a step moving without an agent watching it. A failed turn, or a turn that
//                    ends without the step's marker, marks the story `stalled` and the tick nudges that
//                    session; a session that is gone, closed or errored is replaced by a fresh one. Each recovery is
//                    counted per cause (cause_tally, see recovery.ts); after maxRetries of one cause the story blocks,
//                    and resumes if the step's marker arrives late. A story
//                    whose worktree is gone goes to its branch's PR.
//                    A failed turn that hit the plan's usage limit isn't a retry: the story is paused until
//                    the reset time in the message (an hour on if it names none), then nudged.
//                    Each tick also reads live plan usage from Paseo. While a step's provider is at its limit
//                    the loop starts no story on it and pauses a stalled or dead step (paused_until,
//                    paused_for) instead of nudging into the wall; a given-up step block from around when the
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


export type { LoopHost } from "../shared/loop-host";
// Repos with an initiative that has been started, so the tick knows where to look. Each loop gets its
// file from `createInitiativeLoop`, so a test can point it away from the real home folder.
export const initiativeLoopsFile = (home = homedir()) => join(home, ".orchestrator", "initiative-loops.json");
export { RESTART_LINE };
export { RESUME_LINE, storyCap } from "./initiative-loop/common";
export type { BlockKind, ReadCost, StoryControlResult, PhaseRef, PhaseControlResult } from "./initiative-loop/common";
export { LEGACY_HOLD, activePhase, initiativeAt, phaseHeld, readRegistry, readyStories } from "./initiative-loop/registry";




export function createInitiativeLoop(
  readConfig: () => Promise<LoopConfig>,
  readAgentConfig: (host: LoopHost, step: LoopStep, loop: LoopConfig) => Promise<AgentCreateConfig>,
  // The drawer's phases and skill sources: each step loads its phase's extras.
  readPipeline: () => Promise<{ phases: Phase[]; sources: SkillSource[] }>,
  // The branch prefix (`dm`), or null for none.
  readInitials: () => Promise<string | null> = async () => null,
  // The cost cap: a story at or over it blocks at its turn end. Absent, nothing is capped.
  readCost?: ReadCost,
  // Told when a story blocks on the cost cap, with the agent whose turn hit it.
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
  verify?: VerifyDriver, // The Verify runner; absent, the real one (tests inject a fake).
  // Alerts (server/alerts.ts): after each tick, a story marked `alert` is sent to the person once. Absent, nothing is sent.
  alerts?: LoopContext["alerts"],
  // Story records (server/story-record.ts): written when a story merges or the loop gives up, pruned daily. Absent, nothing is written.
  storyRecord?: LoopContext["storyRecord"],
  // The home folder a merged story's Debrief folder is deleted from. Absent, nothing is deleted.
  debriefHome?: string,
  // Seeds a repo's memory when it has none; absent, no seed runs (tests that build the loop directly); the app and the CLI loops pass `realSeedMemory`.
  seedMemory?: LoopContext["seedMemory"],
  // Correction capture for a merged story. Absent, nothing is captured; production passes `realCaptureCorrections` (Haiku files the story's mistakes as candidate notes).
  captureCorrections?: LoopContext["captureCorrections"],
  // Refreshes seeded notes from a merged story's worktree before merge upkeep; absent, none is refreshed (CLI loops).
  refreshMemory?: LoopContext["refreshMemory"],
  // Re-checks a merged story's unverified notes after upkeep; absent, none is re-checked. Production passes `realDistillMemory`.
  distillMemory?: LoopContext["distillMemory"],
) {
  const ctx = createContext({ readConfig, readAgentConfig, readPipeline, readInitials, readCost, onCostCap, readAdopted, readFactoryRoot, onRoundNudge, registryFile, managerPush, alerts, readTree, verify, storyRecord, debriefHome, seedMemory, captureCorrections, refreshMemory, distillMemory });

  return {
    // Review's agent config for a worktree (the profile acceptance uses); null when the runner config can't be read.
    async reviewConfig(loopHost: LoopHost, worktree: string, repoRoot: string) {
      return stepAgentConfig(ctx, loopHost, await readConfig(), "review", worktree, repoRoot);
    },

    rememberHost(next: LoopHost) {
      ctx.host = next;
    },

    start(loopHost: LoopHost, input: { repo: string; initiative: string }) {
      ctx.host = loopHost;
      return ctx.serial(async () => {
        try {
          const init = initiativeAt(input.repo, input.initiative);
          register(registryFile, init.root);
          writeFrontmatter(join(init.dir, "initiative.md"), { loop: "on" });
          await refreshLimits(ctx, loopHost);
          const result = await sweep(ctx, loopHost, await readConfig(), init);
          return { ok: true, error: null, ...result };
        } catch (cause) {
          return { ok: false, error: cause instanceof Error ? cause.message : String(cause), started: [], reason: "" };
        }
      });
    },

    stop(input: { repo: string; initiative: string }) {
      return ctx.serial(async () => {
        try {
          const init = initiativeAt(input.repo, input.initiative);
          writeFrontmatter(join(init.dir, "initiative.md"), { loop: "off" });
          return { ok: true, error: null };
        } catch (cause) {
          return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
        }
      });
    },
    // biome-ignore lint/nursery/noMisusedPromises: turnEndMethods returns a plain object of methods, not a Promise (inference false positive)
    ...turnEndMethods(ctx),

    ...controlMethods(ctx),
    // biome-ignore lint/nursery/noMisusedPromises: prMethods returns a plain object of methods, not a Promise (inference false positive)
    ...prMethods(ctx),
    // biome-ignore lint/nursery/noMisusedPromises: supervisionMethods returns a plain object of methods, not a Promise (inference false positive)
    ...supervisionMethods(ctx),
  };
}