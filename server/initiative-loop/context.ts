import type { AgentCreateConfig } from "../../shared/agent-runner";
import type { LoopConfig } from "../../shared/initiative-loop";
import type { LoopHost } from "../../shared/loop-host";
import type { LoopTree } from "../../shared/loop-tree";
import type { Phase, SkillSource } from "../../shared/pipeline";
import type { AlertEvent, Alerts } from "../alerts";
import type { ManagerPush } from "../manager-push";
import type { StoryRecords } from "../story-record";
import type { MergeDistillInput, NoteChange } from "../memory-upkeep";
import type { LoopStep } from "../../shared/story-method";
import { realVerifyDriver, type VerifyDriver } from "../verify-gate";
import type { Initiative, ReadCost } from "./common";

// The one object `createInitiativeLoop` builds and hands to every concern: the injected readers and
// callbacks, the registry file, the manager push and the tree reader, plus the loop's mutable state.
export type LoopContext = {
  readConfig: () => Promise<LoopConfig>;
  readAgentConfig: (host: LoopHost, step: LoopStep, loop: LoopConfig) => Promise<AgentCreateConfig>;
  readPipeline: () => Promise<{ phases: Phase[]; sources: SkillSource[] }>;
  readInitials: () => Promise<string | null>;
  readCost?: ReadCost;
  onCostCap?: (agentId: string) => void;
  readAdopted: (init: Initiative) => Set<string> | Promise<Set<string>>;
  readFactoryRoot: () => Promise<string | null>;
  // Seeds a repo's `.harness/memory/` when it has none (the repo analyzer). Absent, a step starts without a seed and so without a brief.
  seedMemory?: (root: string) => Promise<void>;
  // Re-seeds the repo root's code-derived notes from a merged story's worktree, just before merge upkeep reads memory; absent, notes are not refreshed.
  refreshMemory?: (root: string, worktree: string) => Promise<unknown>;
  // Re-checks a merged story's `unverified` notes with the one-shot model, after upkeep; absent, none is re-checked.
  distillMemory?: (input: MergeDistillInput) => Promise<NoteChange[]>;
  // The seed in flight per repo root, so parallel first steps share one run.
  memorySeeds: Map<string, Promise<void>>;
  // The home folder a story's Debrief folder lives under, deleted when the story merges; absent, nothing is deleted.
  debriefHome?: string;
  onRoundNudge?: (agentId: string, line: string, spend?: string) => boolean | Promise<boolean>;
  registryFile: string;
  managerPush?: ManagerPush;
  // Writes a story's record when it merges or the loop gives up, and prunes old ones; absent, nothing is written.
  storyRecord?: StoryRecords;
  // Captures a merged story's mistakes as correction notes, in the background; absent, nothing is captured.
  captureCorrections?: (input: { root: string; story: { id: string; path: string }; worktree: string | null; prUrl: string }) => unknown;
  // The alerts pass and the full Control Room link to one story (repo root, initiative slug, story id); absent, nothing is sent.
  alerts?: { alerts: Alerts; link: (root: string, slug: string, storyId: string) => string; targets?: (repo: string) => Promise<AlertEvent[]> };
  readTree?: (repo: string) => LoopTree | null | undefined;
  // The Verify runner the PR watch starts and reads; tests inject a fake.
  verify: VerifyDriver;
  host: LoopHost | null;
  // Providers at their plan limit, from the last read of live plan usage: since when the loop has seen
  // it, and until when it holds. In memory only, so a restart forgets `since` until the next read.
  limits: Map<string, { since: number; until: number }>;
  // Each step's provider for one checkout, read once per tick; null when its config can't be read.
  // The key is the step plus the directory the pipeline file was read from, so two repos don't share one.
  stepProviders: Map<string, string | null>;
  // Steps started by this process, so a repeated event can't start one twice before its label shows.
  started: Set<string>;
  // The turn each running agent was last seen on, and when.
  turnSeen: Map<string, { turnId: string; at: number }>;
  // Stale initiative entries (`root:slug`) already warned about, so a tick names each once.
  warnedMissing: Set<string>;
  // One loop action at a time: Start, turn ends and the tick all read and write the same story files.
  serial: <T>(task: () => Promise<T>) => Promise<T>;
};

type Injected = Omit<LoopContext, "host" | "limits" | "stepProviders" | "started" | "memorySeeds" | "turnSeen" | "warnedMissing" | "serial" | "verify"> & { verify?: VerifyDriver };

export function createContext(injected: Injected): LoopContext {
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = chain.then(task, task);
    chain = run.catch(() => undefined);
    return run;
  };
  return {
    ...injected,
    verify: injected.verify ?? realVerifyDriver,
    host: null,
    limits: new Map(),
    stepProviders: new Map(),
    started: new Set(),
    memorySeeds: new Map(),
    turnSeen: new Map(),
    warnedMissing: new Set(),
    serial,
  };
}
