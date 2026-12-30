// Acts on a blocked cause: the policy (shared/recovery.ts) says what to do, this does it.
import type { BlockCause } from "../shared/block-cause";
import { bump, clearCauses, formatTally, nextRecovery, parseTally, type Tally } from "../shared/recovery";
import type { StuckSignal } from "../shared/stuck";
import { readCycles } from "../shared/story-method";
import type { LoopStep } from "../shared/story-method";
import { adviseOnce } from "./advisor";
import { readStoryFiles, writeFrontmatter } from "./harness-layout";
import { recordDecision, recoverText } from "./decision-log";
import { initiativeOfStory, recordStory } from "./story-record";
import { RESUME_LINE, block, readText, stateFile, type BlockKind, type Initiative, type StoryFile } from "./initiative-loop/common";
import { startConflictFixer } from "./initiative-loop/conflict-fixer";
import type { LoopContext } from "./initiative-loop/context";
import { startStep } from "./initiative-loop/steps";
import { nudgePrompt } from "./story-steps";
import { endStep } from "./step-telemetry";
import { stepOf } from "./story-tree";

// What the caller saw: why in words, the block kind and stuck signal to use if it gives up, and where
// the turn was (mid-turn steers the nudge in, long-run interrupts it, otherwise a plain send).
export type RecoveryEvidence = {
  reason: string;
  // What the block says when it gives up, when that differs from the nudge (e.g. it names the step).
  blockReason?: string;
  kind?: BlockKind;
  signal?: StuckSignal;
  turn?: "idle" | "mid-turn" | "long-run";
  // Where the story lives, so a restart can start its step again.
  loop?: { init: Initiative; phaseDir: string };
  // A usage limit's reset and provider, from the caller's `limitFor`.
  limit?: { until: Date; provider: string };
  // A provider-error backoff that has run out: act on it now, without counting the error again.
  dueBackoff?: boolean;
  // The step's session is still alive, so a restart is a nudge into it.
  alive?: boolean;
  // No session to act on: a counted retry is a re-check on the next tick (a gone worktree).
  recheck?: boolean;
};

// Progress answers these: a step that moves again starts its stuck spells over (session causes reset by step).
const STUCK_CAUSES = ["idle", "ceremony", "same-test-failing"] as const;

export function clearStuckTally(story: StoryFile) {
  const tally = parseTally(story.meta.cause_tally);
  if (STUCK_CAUSES.some((cause) => tally[cause])) writeFrontmatter(story.path, { cause_tally: formatTally(clearCauses(tally, STUCK_CAUSES)) });
}

const BEHAVIOR = { "mid-turn": "steer", "long-run": "interrupt" } as const;

// Resolves false only when a nudge was meant to go out and its send failed (the attempt is still counted),
// so a turn end can stall the step for the tick to act on. Every other outcome (acted, waited, blocked) is true.
export async function recover(ctx: LoopContext, story: StoryFile, cause: BlockCause, evidence: RecoveryEvidence): Promise<boolean> {
  const cap = (await ctx.readConfig()).maxRetries;
  const tally = parseTally(story.meta.cause_tally);
  // The backoff was counted when it began; now only the restart is left.
  if (evidence.dueBackoff) {
    writeFrontmatter(story.path, { backoff_until: null });
    return relaunch(ctx, story, cause, evidence, tally[cause] ?? 1, undefined, false);
  }
  // The advisor speaks once per step and round, in the same format `adviseOnce` writes.
  const advised = story.meta.advised_for === `${story.meta.step || "implement"}:${Number(story.meta.round) || 1}`;
  const next = nextRecovery(cause, tally, { cap, until: evidence.limit?.until.toISOString(), advised });
  if (next.action === "wait") {
    // A limit with no reset time can't be waited out. A pause is never counted.
    if (!evidence.limit) return escalate(ctx, story, cause, evidence);
    writeFrontmatter(story.path, { paused_until: evidence.limit.until.toISOString(), paused_for: evidence.limit.provider, stalled: null });
    recordDecision(story, { kind: "recover", text: `Loop paused ${story.id} (usage limit)`, by: "policy", why: `${evidence.limit.provider} hit its usage limit; waiting until ${evidence.limit.until.toISOString()}` });
    return true;
  }
  // `advise` starts the one read-only advisor (it blocks on its own failures); only a tally at the cap alerts the person.
  if (next.action === "advise") {
    recordDecision(story, { kind: "recover", text: recoverText.advise(story.id), by: "policy", why: `${cause} kept failing after ${cap} retries` });
    return adviseOnce(ctx, story, evidence);
  }
  if (next.action !== "retry") return escalate(ctx, story, cause, evidence, next.atCap ? cap : undefined, Boolean(story.meta.advised_for), true);
  if (next.how === "merge-main") return mergeMain(ctx, story, cause, tally, evidence, cap);
  // The attempt counts even if the send fails, so a dead send can't be retried forever.
  const attempt = (tally[cause] ?? 0) + 1;
  recordDecision(story, { kind: "recover", text: recoverText.retry(cause, attempt, cap), by: "policy", why: evidence.reason });
  writeFrontmatter(story.path, {
    cause_tally: formatTally(bump(tally, cause)),
    ...(next.how === "restart-after-backoff" ? { backoff_until: new Date(Date.now() + (next.delaySec ?? 0) * 1000).toISOString() } : {}),
  });
  if (next.how === "restart-after-backoff" || evidence.recheck) return true;
  if (next.how === "nudge") return nudge(ctx, story, evidence);
  // A full context can't be nudged out of: fresh-compact starts a new session even when the old one is open.
  const fresh = next.how === "fresh-compact";
  return relaunch(ctx, story, cause, evidence, attempt, fresh ? RESUME_LINE : undefined, fresh);
}

// A conflicting PR: the attempt is counted, the story blocks on its PR (the board card and the Fix conflicts button
// read that block), and one conflict fixer starts to merge the base in. Without a host or a place for the story
// to live there is no fixer to start, so it stays blocked.
async function mergeMain(ctx: LoopContext, story: StoryFile, cause: BlockCause, tally: Tally, evidence: RecoveryEvidence, cap: number): Promise<boolean> {
  writeFrontmatter(story.path, { cause_tally: formatTally(bump(tally, cause)) });
  recordDecision(story, { kind: "recover", text: recoverText.retry(cause, (tally[cause] ?? 0) + 1, cap), by: "policy", why: evidence.reason });
  escalate(ctx, story, cause, { ...evidence, kind: evidence.kind ?? "pr" }, undefined, false, false);
  if (!ctx.host || !evidence.loop) return true;
  const { init, phaseDir } = evidence.loop;
  const fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
  const { error } = await startConflictFixer(ctx, ctx.host, init, fresh);
  if (error) recordDecision(story, { kind: "recover", text: `Conflict fixer for ${story.id} did not start: ${error}`, by: "policy", why: "the merge-main retry has no fixer, so the story stays blocked on its PR" });
  return true;
}

async function nudge(ctx: LoopContext, story: StoryFile, evidence: RecoveryEvidence) {
  const behavior = evidence.turn ? BEHAVIOR[evidence.turn as keyof typeof BEHAVIOR] : undefined;
  // No host means there is nothing to send to: report it as unsent.
  if (!ctx.host) return false;
  // False when the send failed (the attempt still counts); a turn end stalls the step so the tick acts on it.
  return ctx.host.sendToStep(story.meta.agent, nudgePrompt(evidence.reason), behavior ? { activeTurnBehavior: behavior } : undefined).then(() => true, () => false);
}

// A live session is nudged; a dead one is replaced by a new session for the same step, resuming from state.md.
async function relaunch(ctx: LoopContext, story: StoryFile, cause: BlockCause, evidence: RecoveryEvidence, attempt: number, resumeLine: string | undefined, replaceLive: boolean): Promise<boolean> {
  if ((evidence.alive && !replaceLive) || !ctx.host || !evidence.loop) return nudge(ctx, story, evidence);
  const { meta } = story;
  const { init, phaseDir } = evidence.loop;
  const step = stepOf(meta.worktree, meta.step) as LoopStep;
  const state = readText(stateFile(meta.worktree));
  const cycle = meta.cycle ? readCycles(state).find((item) => String(item.number) === meta.cycle) : undefined;
  // A subagent-cycles parent comes back as a parent, with the cycles still open.
  const cycles = meta.cycles === "subagents" ? readCycles(state).filter((item) => !item.done) : undefined;
  const fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
  // The dead attempt ends here, before the new one's start time replaces its own.
  await endStep(fresh, "failed", [evidence.reason], { cause });
  await startStep(ctx, ctx.host, await ctx.readConfig(), init, phaseDir, fresh, step, Number(meta.round) || 1, {
    cycle, cycles, attempt, phase: meta.step, resumeLine,
  });
  return true;
}

const ADVISED_NOTE = "Retries and the advisor couldn't fix it; read ## Advisor in .harness/state.md.";

// `record` is false for a block that is a retry in progress (a conflict the fixer is about to work on), which is not a give-up.
function escalate(ctx: LoopContext, story: StoryFile, cause: BlockCause, evidence: RecoveryEvidence, capReached?: number, advised = false, record = true): boolean {
  const reason = evidence.blockReason ?? evidence.reason;
  if (record) recordDecision(story, { kind: "recover", text: recoverText.giveUp(story.id, cause), by: "policy", why: capReached !== undefined ? `${cause} reached its retry cap (${capReached})` : `${cause}: ${evidence.reason}` });
  block(story, advised && cause === "same-test-failing" ? `${reason} ${ADVISED_NOTE}` : reason, cause, evidence.kind, true, evidence.signal, capReached !== undefined ? cause : undefined);
  if (record) recordStory(ctx.storyRecord, evidence.loop?.init ?? initiativeOfStory(story), story, "gave-up");
  return true;
}
