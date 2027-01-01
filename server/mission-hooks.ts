import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import type { LoopStep } from "../shared/story-method";
import type { PackGuardPorts } from "./factory-pack-guard";
import {
  ensureQuickpressWorktreeBootstrap,
  ensureQuickpressWorktreeDeps,
  ensureQuickpressWorktreeMaxFixes,
  filterQuickpressTestFailures,
  isReaScout,
  quickpressNoteQaSpawn,
  quickpressOnQaTurnEnded,
  quickpressProofGuard,
  quickpressQaSpawnGate,
  quickpressReaMissionMaxFixes,
  quickpressReaReviewGate,
  quickpressReaStartGate,
  quickpressReaUsesBuildSeat,
  quickpressSeatLines,
  reaScoutGuard,
  reaScoutPackProblems,
  scoutProvesNoGap,
} from "./quickpress-rea-factory";

// What the tick hands a hook, and what a gate answers: the tick's own ports and waiting result, kept structural.
type HookPorts = Parameters<typeof quickpressProofGuard>[2];
type HookWaiting = { kind: "waiting"; slice: string; why: string };

// The one seam for mission-specific factory code. Factory code asks `missionHooks(mission)` and never compares a
// mission name; the registration lines below are the only place outside a mission's own module that name one.
export type MissionHooks = {
  // Every seat and step model comes from the mission's own `pipeline.json`, never from the Orchestrator, Hearthplay or
  // product-repo defaults (Cursor Opus for Plan, Grok for Review, Claude Opus managers).
  modelsFromPipeline?: true;
  // Antigravity model per loop step when the mission has no `pipeline.json`; a step not listed keeps the caller's config.
  stepModels?: Partial<Record<LoopStep, string>>;
  // Extra seat-prompt lines for this mission.
  seatLines?: (slice: FactorySlice, seat: string, fullAtShip: boolean) => string[];
  // A slice the tick must not start or carry on: answers a waiting result, or null to go on.
  proofGuard?: (root: string, slice: FactorySlice, ports: HookPorts) => Promise<HookWaiting | null>;
  startGate?: (root: string, slice: FactorySlice, seat: string, ports: HookPorts) => Promise<HookWaiting | null>;
  onQaTurnEnded?: (root: string, slice: FactorySlice, ports: HookPorts) => Promise<void>;
  noteQaSpawn?: (root: string, slice: FactorySlice) => void;
  // Makes a worktree ready for a seat; throws when it cannot. `setupWhat` says what it does, for the waiting message.
  setupWorktree?: (args: {
    root: string;
    slice: FactorySlice;
    worktree: string;
    isolated: boolean;
    source: string | undefined;
    deps: boolean;
    maxFixes: boolean;
  }) => void;
  setupWhat?: string;
  // Scout slices (research that proves a gap with an evidence pack, or proves none) and the ship path they share.
  isScout?: (root: string, slice: FactorySlice) => boolean;
  usesBuildSeat?: (root: string, slice: FactorySlice, storyStep: string | undefined) => boolean;
  // The scout's evidence pack problems before its review starts: none when it proves no gap; "waiting" while the pack guard runs.
  scoutPackProblems?: (root: string, slice: FactorySlice, ports: PackGuardPorts | undefined) => Promise<string[] | { waiting: string }>;
  filterTestFailures?: (root: string, slice: FactorySlice, failing: string) => { failing: string; setupOnly: boolean };
  reviewGate?: (root: string, slice: FactorySlice, ports: HookPorts) => Promise<HookWaiting | null>;
  // Max Fix rounds at ship, in place of the repo's own setting.
  maxFixes?: (root: string) => number;
  // A dead Fix agent is never restarted on the same head.
  keepDeadFix?: true;
  // The provider Review round 2 may keep over the mission's pinned reviewer model.
  reviewR2Provider?: string;
  // The folder, relative to the worktree, that holds one evidence pack per ticket; the pack guard looks in `<folder>/<ticket>`.
  packEvidenceRel?: string;
};

export const QUICKPRESS_REA_MISSION = "quickpress-rea";
export const WISCODES_QUICKPRESS_MISSION = "wiscodes-quickpress";

// Each of these already checks whether the mission's gate applies to the slice, so both missions take them.
const SCOUT_HOOKS: MissionHooks = {
  packEvidenceRel: join(".harness", "initiatives", "bricks-parity-rea-rework", "evidence"),
  isScout: (root, slice) => isReaScout(root, slice),
  usesBuildSeat: (root, slice, storyStep) => quickpressReaUsesBuildSeat(root, slice, storyStep),
  scoutPackProblems: async (root, slice, packGuard) => {
    if (!isReaScout(root, slice) || scoutProvesNoGap(slice.proof)) return [];
    const problems = reaScoutPackProblems(root, slice);
    // Only a pack that otherwise passes is worth the two guard runs.
    if (problems.length) return problems;
    const guard = await reaScoutGuard(root, slice, packGuard);
    return "waiting" in guard ? guard : guard.problems;
  },
  filterTestFailures: (root, slice, failing) => filterQuickpressTestFailures(root, slice, failing),
  reviewGate: (root, slice, ports) => quickpressReaReviewGate(root, slice, ports),
};

const MISSION_HOOKS: Readonly<Record<string, MissionHooks>> = {
  [QUICKPRESS_REA_MISSION]: {
    ...SCOUT_HOOKS,
    modelsFromPipeline: true,
    maxFixes: (root) => quickpressReaMissionMaxFixes(root),
    keepDeadFix: true,
    // Arrows, so the import cycle through the mission module never reads a binding while this file loads.
    seatLines: (slice, seat, fullAtShip) => quickpressSeatLines(slice, seat, fullAtShip),
    proofGuard: (root, slice, ports) => quickpressProofGuard(root, slice, ports),
    startGate: async (root, slice, seat, ports) =>
      (await quickpressQaSpawnGate(root, slice, seat, ports)) ?? (await quickpressReaStartGate(root, slice, seat, ports)),
    onQaTurnEnded: (root, slice, ports) => quickpressOnQaTurnEnded(root, slice, ports),
    noteQaSpawn: (root, slice) => quickpressNoteQaSpawn(root, slice),
    setupWorktree: ({ root, slice, worktree, isolated, source, deps, maxFixes }) => {
      ensureQuickpressWorktreeBootstrap(worktree, slice.id, isolated, source);
      if (deps) ensureQuickpressWorktreeDeps(worktree, source);
      if (maxFixes) ensureQuickpressWorktreeMaxFixes(worktree, root);
    },
    setupWhat: "yarn install (root + builder sub-package)",
  },
  [WISCODES_QUICKPRESS_MISSION]: {
    ...SCOUT_HOOKS,
    modelsFromPipeline: true,
    seatLines: (slice, seat, fullAtShip) => quickpressSeatLines(slice, seat, fullAtShip),
    reviewR2Provider: "antigravity/gemini-helium",
    stepModels: {
      plan: "claude-opus-5-5",
      review: "gemini-4-neon",
      implement: "gemini-helium",
      fix: "gemini-helium",
      diagnose: "gemini-helium",
    },
  },
};

export const missionHooks = (mission: string | null | undefined): MissionHooks | null =>
  mission && Object.hasOwn(MISSION_HOOKS, mission) ? MISSION_HOOKS[mission] : null;
