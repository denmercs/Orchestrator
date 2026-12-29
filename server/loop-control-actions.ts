import { randomUUID } from "node:crypto";
import { loadControlRoomState, saveParallel } from "./control-room-state";
import type { LoopHost } from "../shared/loop-host";
import type { ActResult, StoryState } from "../shared/control-room";
import type { PhaseControlResult, PhaseRef, StoryControlResult } from "./initiative-loop";

// The loop controls the Control Room can reach (see CONTEXT.md, "Manager pause"). The real initiative loop fits this port.
export type LoopControlPort = {
  setPauseAfterStep(input: StoryRef, on: boolean): Promise<StoryControlResult>;
  pauseStory(input: StoryRef): Promise<StoryControlResult>;
  resumeManagerPause(input: StoryRef): Promise<StoryControlResult>;
  markDiscovered(input: StoryRef): Promise<StoryControlResult>;
  holdStory(input: StoryRef): Promise<StoryControlResult>;
  holdPhase(input: PhaseRef): Promise<PhaseControlResult>;
  releasePhase(input: PhaseRef): Promise<PhaseControlResult>;
  // The ids of the stories that would start in the phase now (once released, if held).
  wouldStart(input: PhaseRef): Promise<string[]>;
  // The ids a proposed parallel value would start across the loop-on initiatives, and one advance per initiative to start them.
  wouldStartAll(parallel: number): Promise<string[]>;
  fill(): Promise<string[]>;
  // Loop off / on for an initiative: the real initiative loop's stop and start.
  stop(input: LoopRef): Promise<{ ok: boolean; error: string | null }>;
  start(host: LoopHost, input: LoopRef): Promise<{ ok: boolean; error: string | null }>;
};

type LoopRef = { repo: string; initiative: string };

type StoryRef = { repo: string; initiative: string; storyId: string };
// One input shape for every handler here: story actions fill the story fields, phase actions `phase`, undo `token`.
export type LoopStoryInput = StoryRef & { on?: boolean; phase?: string; token?: string; confirmed?: boolean; n?: number | null; from?: number };
export type LoopHandlerContext = {
  loop: LoopControlPort;
  connected: () => Promise<boolean>;
  now?: () => Date;
  stateFile?: string;
  parallelSetting?: () => Promise<number>;
  // The Paseo host Resume loop starts the loop with.
  loopHost?: LoopHost;
};
export type LoopHandler = (input: LoopStoryInput, ctx: LoopHandlerContext) => Promise<ActResult>;

// The story as the loop reports it after the call, so a refused card can redraw.
function result(input: StoryRef, outcome: StoryControlResult): ActResult {
  const state: StoryState | null = outcome.status === null ? null : { storyId: input.storyId, status: outcome.status, blockKind: "" };
  return { ok: outcome.error === null, error: outcome.error, state, agentId: null, undo: null, confirm: null };
}

// How long an undo token stays good, and the tokens waiting to be used: token to the inverse action. In memory only.
const UNDO_MS = 5_000;
const undos = new Map<string, { run: () => Promise<ActResult>; expiresAt: number }>();
// Stores an undo and drops the ones that have expired, so unused tokens don't pile up.
function addUndo(token: string, entry: { run: () => Promise<ActResult>; expiresAt: number }, now: number) {
  for (const [key, old] of undos) if (old.expiresAt < now) undos.delete(key);
  undos.set(token, entry);
}

function phaseResult(outcome: PhaseControlResult, undo: ActResult["undo"] = null): ActResult {
  return { ok: outcome.error === null, error: outcome.error, state: null, agentId: null, undo: outcome.error === null ? undo : null, confirm: null };
}

const NO_PHASE = "That action needs a phase.";

// `notConnected` is the dispatcher's refusal text, passed in so this file doesn't import the dispatcher.
export function createLoopControlHandlers(notConnected: string) {
  // Resume loop starts the loop, so it needs Paseo.
  const resumeLoop = async (input: LoopRef, ctx: LoopHandlerContext): Promise<ActResult> => {
    if (!ctx.loopHost || !(await ctx.connected())) return phaseResult({ error: notConnected, held: false });
    const outcome = await ctx.loop.start(ctx.loopHost, input);
    return phaseResult({ error: outcome.ok ? null : (outcome.error ?? "The loop could not be resumed."), held: false });
  };
  return {
    // Hold and release only write phase.md, so they work when Paseo isn't connected.
    "hold-phase": async (input, ctx) => {
      if (!input.phase) return phaseResult({ error: NO_PHASE, held: false });
      const phase = { repo: input.repo, initiative: input.initiative, phase: input.phase };
      const outcome = await ctx.loop.holdPhase(phase);
      const now = (ctx.now?.() ?? new Date()).getTime();
      if (outcome.error !== null) return phaseResult(outcome);
      const token = randomUUID();
      // Undo releases at once: the person already chose, so it needs no confirm.
      addUndo(token, { run: async () => phaseResult(await ctx.loop.releasePhase(phase)), expiresAt: now + UNDO_MS }, now);
      return phaseResult(outcome, { token, expiresAt: new Date(now + UNDO_MS).toISOString() });
    },
    "release-phase": async (input, ctx) => {
      if (!input.phase) return phaseResult({ error: NO_PHASE, held: false });
      const phase = { repo: input.repo, initiative: input.initiative, phase: input.phase };
      if (input.confirmed !== true) {
        const stories = await ctx.loop.wouldStart(phase);
        const message = stories.length === 0 ? "Releasing starts no stories right now." : `Releasing starts ${stories.length} ${stories.length === 1 ? "story" : "stories"}: ${stories.join(", ")}.`;
        return { ok: false, error: "confirm", state: null, agentId: null, undo: null, confirm: { kind: "release", message, stories } };
      }
      const outcome = await ctx.loop.releasePhase(phase);
      // The stories the confirm listed start now, not at the next tick.
      if (outcome.error === null && (await ctx.connected())) await ctx.loop.fill();
      return phaseResult(outcome);
    },
    // Set parallel: the override lives in the Control Room state file. Lowering applies at once; raising asks first
    // (listing what it would start) unless autoConfirm.parallel is set. Only the fill needs Paseo.
    "set-parallel": async (input, ctx) => {
      if (!ctx.stateFile || !ctx.parallelSetting || input.n === undefined || input.from === undefined) return phaseResult({ error: "Parallel can't be set from here.", held: false });
      const { stateFile } = ctx;
      const setting = await ctx.parallelSetting();
      // Read after the await, so the check and the save below see the same file with nothing in between.
      const state = loadControlRoomState(stateFile);
      const current = state.parallel ?? setting;
      if (current !== input.from) return phaseResult({ error: `Parallel is now ${current}, not ${input.from}.`, held: false });
      const target = input.n ?? setting;
      if (target > current) {
        if (input.confirmed !== true && !state.autoConfirm.parallel) {
          const stories = await ctx.loop.wouldStartAll(target);
          const message = stories.length === 0 ? `Raising parallel to ${target} starts no stories right now.` : `Raising parallel to ${target} starts ${stories.length} ${stories.length === 1 ? "story" : "stories"}: ${stories.join(", ")}.`;
          return { ok: false, error: "confirm", state: null, agentId: null, undo: null, confirm: { kind: "parallel", message, stories } };
        }
        saveParallel(stateFile, input.n);
        if (await ctx.connected()) await ctx.loop.fill();
        return phaseResult({ error: null, held: false });
      }
      saveParallel(stateFile, input.n);
      if (target === current) return phaseResult({ error: null, held: false });
      const now = (ctx.now?.() ?? new Date()).getTime();
      const token = randomUUID();
      // Undo puts the override back as it was (a number, or none), without asking.
      const run = async () => {
        saveParallel(stateFile, state.parallel);
        return phaseResult({ error: null, held: false });
      };
      addUndo(token, { run, expiresAt: now + UNDO_MS }, now);
      return phaseResult({ error: null, held: false }, { token, expiresAt: new Date(now + UNDO_MS).toISOString() });
    },
    // Pause loop only writes initiative.md, so it works when not connected. Its undo resumes, which needs Paseo.
    "pause-loop": async (input, ctx) => {
      const outcome = await ctx.loop.stop(input);
      if (!outcome.ok) return phaseResult({ error: outcome.error ?? "The loop could not be paused.", held: false });
      const now = (ctx.now?.() ?? new Date()).getTime();
      const token = randomUUID();
      addUndo(token, { run: () => resumeLoop(input, ctx), expiresAt: now + UNDO_MS }, now);
      return phaseResult({ error: null, held: false }, { token, expiresAt: new Date(now + UNDO_MS).toISOString() });
    },
    "resume-loop": (input, ctx) => resumeLoop(input, ctx),
    "keep-story": async (input, ctx) => result(input, await ctx.loop.markDiscovered(input)),
    "hold-story": async (input, ctx) => result(input, await ctx.loop.holdStory(input)),
    undo: async (input, ctx) => {
      const entry = input.token ? undos.get(input.token) : undefined;
      if (input.token) undos.delete(input.token);
      if (!entry || entry.expiresAt < (ctx.now?.() ?? new Date()).getTime()) return phaseResult({ error: "That can no longer be undone.", held: false });
      return entry.run();
    },
    // These two only write the story file, so they work when Paseo isn't connected.
    "pause-after-step": async (input, ctx) => result(input, await ctx.loop.setPauseAfterStep(input, input.on === true)),
    "pause-story": async (input, ctx) => result(input, await ctx.loop.pauseStory(input)),
    // Resume starts the next step, so it needs Paseo.
    "resume-manager-pause": async (input, ctx) => {
      if (!(await ctx.connected())) {
        return { ...result(input, { error: notConnected, status: null }) };
      }
      return result(input, await ctx.loop.resumeManagerPause(input));
    },
  } satisfies Record<string, LoopHandler>;
}
