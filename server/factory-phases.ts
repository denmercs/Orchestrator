import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type FactorySlice, TICKET_KEY } from "../shared/factory";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import {
  MARKERS,
  afterImplement,
  afterReview,
  commitSubject,
  finishedCycles,
  implementStart,
  readCycles,
  readMarker,
  readSection,
  statusSection,
  writeMarker,
  type LoopStep,
} from "../shared/story-method";
import { ciAction } from "./ci-watch";
import { sliceDir, writeSliceState } from "./factory-layout";
import type { TickPaseo, TickResult } from "./factory-tick";
import { APPROVE_MESSAGE } from "./gate-actions";
import { storyCost } from "./context-telemetry";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { storyCap, type ReadCost } from "./initiative-loop";
import { type PrStatus, failureReport, prStatus } from "./pr-checks";
import { repoMaxFixes } from "./repo-pipeline";
import { commitStory, failureText, openStoryPr, PushRefused, pushStoryFix, UnresolvedMerge } from "./story-git";
import { pushViolation, slicePolicyPath } from "./guardrail-calls";
import { type launchStep, nudgePrompt } from "./story-steps";
import { budgetMoney } from "../shared/stats-strip";
import { ROUND_NUDGE_AT, roundNudgeDetail, roundNudgeDue, roundNudgeLine } from "../shared/round-nudge";
import { maybeRoundNudge } from "./round-nudge";
import {
  filterQuickpressTestFailures,
  isReaScout,
  quickpressReaUsesBuildSeat,
  quickpressReaMissionMaxFixes,
  quickpressReaReviewGate,
  reaScoutGuard,
  reaScoutPackProblems,
  scoutProvesNoGap,
} from "./quickpress-rea-factory";
import { QUICKPRESS_REA_MISSION } from "./mission-models";
import { canSkipQaOnNonUiR2, wpEnvOnlyBlock } from "./factory-qa-skip";
import { defaultE2ePorts, missionE2e, noteMergeForFullSuite, shipSuite } from "./factory-e2e";
import { FIX_LIST, blockSliceOnGuardrail, blockSliceWithAlert, block, buildGateHold, gateList, runBuildGate } from "./factory-block";
import { buildEvidence, evidenceCheckOn, evidenceCommand, evidenceProofLine } from "./factory-evidence";
import { infraRetry } from "./factory-infra";
import { checkLines, failsOnBaseGate, noteFailedRound, openFindings, roundCapGate } from "./factory-stuck-cap";
import {
  headSha,
  missionAutoApprovePlan,
  missionReviewMode,
  missionSubagentCycles,
  noteReviewed,
  planSteerKey,
  planSteeredForAgent,
  qaPassedThisHead,
  qaVerifiedHead,
  readText,
  retireAgent,
  reviewPassedThisHead,
  short,
  sliceBuildMarkerState,
  sliceFields,
  sliceHarnessPath,
  sliceVerdictState,
  staleVerdictHead,
  worktreeHead,
  PLAN_MARKER_HOLD,
  TEST_DONE,
  TEST_FAILED,
} from "./factory-seat-state";
import { factorySecondReview, secondReviewShipHold } from "./factory-second-review";
import { confirmDead, launcher, sliceSpendKey } from "./factory-seat-launch";
import { recordPlannedPaths } from "./related-story";
import { factoryReviewRounds, recordFactoryExpected, recordFactoryReviewFailed } from "./factory-memory";

export {
  TEST_DONE,
  TEST_FAILED,
  deltaReviewLines,
  listedSeatAgent,
  noteSeatStart,
  planSteeredForAgent,
  planSteerKey,
  retireAgent,
  sliceBuildMarkerState,
} from "./factory-seat-state";
export {
  DIAGNOSIS_LINE,
  REFOCUS,
  UNDO_GUARD,
  confirmDead,
  sliceSpendKey,
  startSeat,
} from "./factory-seat-launch";

export { FIX_LIST, block, blockSliceOnGuardrail, gateList } from "./factory-block";

export const BUILD_DONE = "build-done";
export const STALL_MINUTES = 10;

export type SeatAgent = {
  status?: string;
  archivedAt?: string | null;
  attentionReason?: string | null;
  lastMessage?: string | null;
  labels?: Record<string, string>;
  pendingPermissions?: unknown[] | null;
  lastError?: string | null;
};

export const seatTurnIdle = (session: SeatAgent | undefined | null) =>
  turnEnded(session) && (session?.status === "idle" || session?.attentionReason === "finished");

const turnEnded = (session: SeatAgent | undefined | null) =>
  !session || (session.status !== "running" && session.status !== "initializing");

export const seatLabelMismatch = (slice: FactorySlice, seat: string | null, session: SeatAgent | undefined | null) => {
  const labels = session?.labels;
  if (labels?.kind !== "factory-seat") return false;
  const on = labels["factory-slice"] ?? labels.slice;
  if (on && on !== slice.id) return true;
  if (seat && labels.seat && labels.seat !== seat) return true;
  const recorded = slice.state.seat;
  if (recorded && seat && recorded !== seat) return true;
  return false;
};

export async function sliceAgentStale(
  slice: FactorySlice,
  seat: string | null,
  agentId: string,
  session: SeatAgent | undefined | null,
  agents: TickPaseo["agents"],
): Promise<boolean> {
  if (!session) return await confirmDead(agents, agentId, session);
  if (await confirmDead(agents, agentId, session)) return true;
  if (seatLabelMismatch(slice, seat, session)) return true;
  if ((session?.pendingPermissions?.length ?? 0) > 0) return false;
  return seatTurnIdle(session);
}

// `build-done` lines in proof.md: the word alone on a line, or as a bullet (`- build-done`, `` - `build-done`: … ``).
export function buildDoneCount(proof: string): number {
  return (proof.match(/^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?`?build-done`?(?:\*\*)?(?=[ \t]*$|[ \t]*[:—(–-]|[ \t]+\()/gm) ?? []).length;
}

// An REA scout sent back for another round carries `build_done_seen` (the count when its last round finished): only a new
// `build-done` line ends this round, not last round's still in proof.md.
export function buildDoneSignal(slice: FactorySlice, session: SeatAgent | undefined | null): boolean {
  const seen = slice.state.build_done_seen ?? 0;
  if (buildDoneCount(slice.proof) > seen) return true;
  const said = session?.lastMessage?.trim() ?? "";
  return /\bbuild is done\b/i.test(said);
}

export async function finishBuildSeat(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  ctx: { title: string },
  session?: SeatAgent | null,
): Promise<TickResult | null> {
  const { state } = slice;
  if (state.phase !== "build" || !state.worktree || !existsSync(state.worktree)) return null;
  if (!buildDoneSignal(slice, session)) return null;
  return completeBuildSeat(root, slice, ports, ctx, session);
}

async function completeBuildSeat(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  ctx: { title: string },
  session?: SeatAgent | null,
): Promise<TickResult | null> {
  const { id, mission, state } = slice;
  if (state.phase !== "build" || !state.worktree || !existsSync(state.worktree)) return null;
  const harnessFile = sliceHarnessPath(root, slice);
  const worktreeState = readText(harnessFile);
  const subject = commitSubject(worktreeState, ctx.title);
  await (ports.commit ?? commitStory)(state.worktree, subject);
  let head = "";
  try {
    head = await headSha(state.worktree);
  } catch {
  }
  // The build gate runs once per head: a builder that says it is done again without a new commit goes to the usual stall
  // handling (nudge, then block) instead of re-running the same checks every tick.
  const sliceState = join(sliceDir(root, mission, id), "state.md");
  if (head && frontmatter(readText(sliceState)).gate_head === head) return null;
  const gate = await runBuildGate(root, slice, ports);
  if (!Array.isArray(gate)) return gate;
  if (gate.length) return buildGateHold(root, slice, ports, Boolean(session), gate, head, buildDoneCount(slice.proof));
  if (existsSync(sliceState)) writeFrontmatter(sliceState, { gate_head: null, build_done_seen: null });
  rmSync(join(sliceDir(root, mission, id), FIX_LIST), { force: true });
  const scout = isReaScout(root, slice);
  if (state.story && existsSync(state.story)) {
    const meta = frontmatter(readText(state.story));
    // A scout's story stays on its capture step, so nothing later reads it as an Implement round.
    writeFrontmatter(state.story, {
      ...(scout ? { step: "rea-scout", status: "rea-scouting" } : { step: "implement", status: "implementing" }),
      ...(meta.agent ? { agent: null } : {}),
    });
    const marker = readMarker(worktreeState).marker;
    // Also clears last round's test verdict, so QA's new one is the only one read.
    if (marker !== MARKERS.implementDone) {
      writeFileSync(harnessFile, writeMarker(worktreeState, MARKERS.implementDone), "utf8");
    }
  }
  if (scout) {
    writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { build_done_seen: String(buildDoneCount(slice.proof)) });
    rmSync(join(sliceDir(root, mission, id), FIX_LIST), { force: true });
  }
  writeSliceState(root, mission, id, {
    phase: "test",
    seat: null,
    agent: null,
    idle_since: null,
    build_nudged: false,
    ...(head ? { head } : {}),
  });
  return { kind: "advanced", slice: id, phase: "test" };
}

// A build seat that stopped without `build-done`: a worktree with commits, a clean tree and `evidence_cmd` passing at its
// head finishes the build in its place (proof line, build gate, test), with no new seat and no restart counted. A waiting
// result while the command runs; null when the mission hasn't opted in or the worktree doesn't prove it.
export async function finishFromEvidence(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  ctx: { title: string },
  session?: SeatAgent | null,
): Promise<TickResult | null> {
  const verdict = await buildEvidence(root, slice, ports);
  if (!verdict.proven) return verdict.waiting ? { kind: "waiting", slice: slice.id, why: verdict.waiting } : null;
  const proofFile = join(sliceDir(root, slice.mission, slice.id), "proof.md");
  const line = evidenceProofLine(verdict.facts, evidenceCommand(root, slice.mission) ?? "evidence_cmd");
  const text = readText(proofFile);
  const add = (before: string) => `${[before.trimEnd(), line].filter(Boolean).join("\n")}\n`;
  writeFileSync(proofFile, add(text), "utf8");
  const advanced = await finishBuildSeat(root, { ...slice, proof: add(slice.proof) }, ports, ctx, session);
  if (advanced) {
    await Promise.resolve(ports.steer?.(`Slice ${slice.id} advanced to test from worktree evidence at ${verdict.facts.head.slice(0, 7)}; no seat was restarted.`, slice.mission)).catch(() => undefined);
  }
  return advanced;
}

export async function stallEmptyBuild(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  agentId: string,
): Promise<TickResult | null> {
  const { id, mission, state } = slice;
  if (state.phase !== "build") return null;
  if (buildDoneSignal(slice, undefined)) return null;
  if (!state.build_nudged && ports.send) {
    const ask = isReaScout(root, slice)
      ? "Write `build-done` on its own line in your slice `proof.md` after you commit on the slice branch."
      : "Write `build-done` on its own line in your slice `proof.md` (or set `## Status` to `implement-done` in `.harness/state.md`) after you commit on the slice branch.";
    await ports.send(agentId, nudgePrompt(ask)).catch(() => undefined);
    writeSliceState(root, mission, id, { build_nudged: true });
    return { kind: "waiting", slice: id, why: "its builder finished without proof" };
  }
  if (state.build_nudged) return block(root, slice, ports, "its builder stopped with no `build-done` in proof.md.");
  return null;
}

export function touchIdleSince(root: string, slice: FactorySlice, now: () => number, session: SeatAgent | undefined | null): void {
  const { mission, id, state } = slice;
  if (!state.agent || !seatTurnIdle(session)) {
    if (state.idle_since) writeSliceState(root, mission, id, { idle_since: null });
    return;
  }
  if (!state.idle_since) writeSliceState(root, mission, id, { idle_since: new Date(now()).toISOString() });
}

export function stallTimedOut(slice: FactorySlice, now: () => number): boolean {
  const since = slice.state.idle_since;
  if (!since) return false;
  const started = Date.parse(since);
  if (!Number.isFinite(started)) return false;
  return now() - started >= STALL_MINUTES * 60_000;
}

export function logStall(root: string, slice: FactorySlice, line: string) {
  writeSliceState(root, slice.mission, slice.id, { stall: line });
}

// The failing checks `launchStep` saved on the story (one JSON line), so a restart of the round lists them again.
const storedFailing = (saved: string | undefined) => {
  try {
    const failing: unknown = JSON.parse(saved ?? "");
    return typeof failing === "string" ? failing : undefined;
  } catch {
    return undefined;
  }
};

// The Jira key a slice's work belongs to: its own `jira`, else the `jira` of the story it names (a ticket-started loop story
// has one). Empty when neither holds a well-formed key.
export function sliceTicket(slice: FactorySlice): string {
  if (slice.state.jira) return slice.state.jira;
  const { story } = slice.state;
  const key = story && existsSync(story) ? (frontmatter(readFileSync(story, "utf8")).jira ?? "") : "";
  return TICKET_KEY.test(key) ? key : "";
}

// The story's review rounds, counted apart from `round` (which a failed test run also advances).
const reviewRoundOf = (meta: Record<string, string>) => Number(meta.review_round) || 1;

// `live` is the slice agent's own cost so far, which counts even before its row is written.
const sliceSpend = async (slice: FactorySlice, meta: Record<string, string>, cost: ReadCost, live?: { agentId: string; costUsd: number }) => ({
  spent: storyCost(await cost.rows(), sliceSpendKey(slice), live),
  cap: storyCap(meta, await cost.cap()),
});

// The round 3 nudge for a slice, as one line to the manager. It counts as delivered only when `steer` exists and
// resolves to something other than `false` (`steerManager` returns false with no manager); a throw is not delivered.
// Its line shows the slice's spend against the story's cap when `cost` is wired; the cap is shown here, not enforced.
async function sliceNudge(slice: FactorySlice, ports: TickPaseo, reviewRound: number): Promise<void> {
  const { cost } = ports;
  const steer = ports.steer;
  const file = slice.state.story;
  if (!steer || !file) return;
  const meta = frontmatter(readText(file));
  if (!roundNudgeDue(meta, reviewRound)) return;
  const spend = cost && (await sliceSpend(slice, meta, cost).catch(() => undefined));
  await maybeRoundNudge(file, reviewRound, roundNudgeLine(slice.id, undefined, spend), async (line) => (await steer(line, slice.mission)) !== false);
}

// A nudge nobody received is still pending: each tick tries again while the slice's review round stays at 3 or more.
export async function retryRoundNudge(slice: FactorySlice, ports: TickPaseo): Promise<void> {
  if (!slice.state.story || !existsSync(slice.state.story)) return;
  await sliceNudge(slice, ports, reviewRoundOf(frontmatter(readText(slice.state.story))));
}

// The cost cap for a slice in build, test or review, checked only once its agent's turn has ended (a dead or missing agent
// counts), so nothing new starts over the cap. At or over it the story is marked `block_kind: cost-cap` and the slice blocks.
// Null when under the cap, mid-turn, or when spend can't be read (no `cost` port, no rows, a reader that throws), except
// that a story still marked `cost-cap` waits while spend can't be read, so the raise isn't lost when the step launches.
export async function sliceCostCap(root: string, slice: FactorySlice, ports: TickPaseo): Promise<TickResult | null> {
  const { cost } = ports;
  const file = slice.state.story;
  if (!cost || !file || !existsSync(file)) return null;
  const session = slice.state.agent ? (await ports.agents.ref(slice.state.agent).refresh())?.agent : undefined;
  if (session?.status === "running" || session?.status === "initializing") return null;
  const liveCost = session?.lastUsage?.totalCostUsd;
  const live = slice.state.agent && typeof liveCost === "number" ? { agentId: slice.state.agent, costUsd: liveCost } : undefined;
  const meta = frontmatter(readText(file));
  const marked = meta.block_kind === "cost-cap";
  const read = await Promise.all([cost.rows(), cost.cap()]).catch(() => undefined);
  if (!read) return marked ? { kind: "waiting", slice: slice.id, why: "its cost can't be read, so the cost cap can't be raised yet" } : null;
  const [rows, base] = read;
  const spent = storyCost(rows, sliceSpendKey(slice), live);
  if (spent === null) return null;
  const cap = storyCap(meta, base);
  // Continue: the manager cleared `ready` on a cost-cap block. The cap goes up by the base cap unless spend is already
  // under it (a cap raised by hand), then the marker is dropped and the step goes on.
  if (marked) {
    if (spent >= cap) writeFrontmatter(file, { cost_cap_usd: cap + base });
    writeFrontmatter(file, { block_kind: null });
    return null;
  }
  if (spent < cap) return null;
  writeFrontmatter(file, { block_kind: "cost-cap" });
  return block(
    root,
    slice,
    ports,
    `cost cap (${roundNudgeDetail({ spent, cap })}).`,
    `Clear \`ready\` in its state.md to continue with the cap raised by ${budgetMoney(base)}, or leave it to stay stopped.`,
    false,
  );
}

// `build` runs the loop's steps in the slice's worktree: Plan (Diagnose on a diagnose track), then Implement a cycle at a
// time, committed by the plugin. A step moves on only when its marker is written and the agent's turn has ended. Null
// when this handle can't launch steps, the story isn't ours, or the agent is mid-turn: the pass falls through to seat
// supervision. A Plan turn that ends with no marker is the plan gate: see below.
export async function leaveBuild(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  ctx: Parameters<typeof launchStep>[0]["ctx"],
): Promise<TickResult | null> {
  const { id, mission, state } = slice;
  if (sliceFields(root, slice).phase !== "build") return null;
  const { steps } = ports;
  if (!state.worktree || !existsSync(state.worktree)) return null;
  const meta = state.story && existsSync(state.story) ? frontmatter(readText(state.story)) : {};
  const storyStep = meta.step as LoopStep | undefined;
  // quickpress-rea scouts use the builder seat + `build-done`; ship slices in `implement` accept `build-done` or `implement-done`
  // from `.harness/state.md` so providers omitting `session.lastMessage` still hand off cleanly.
  if (quickpressReaUsesBuildSeat(root, slice, storyStep)) {
    const session = state.agent ? (await ports.agents.ref(state.agent).refresh())?.agent : undefined;
    if (session?.status === "running" || session?.status === "initializing") return null;
    if (!isReaScout(root, slice) && storyStep === "implement") {
      const { text: worktreeState, marker } = sliceBuildMarkerState(root, slice);
      if (marker === MARKERS.implementBlocked) return block(root, slice, ports, "implement is blocked.");
      if (marker === MARKERS.implementDone) {
        const finished = finishedCycles(meta);
        const after = afterImplement(worktreeState, finished);
        if (after.kind === "blocked") return block(root, slice, ports, after.reason);
        if (after.kind === "cycle" && steps) {
          const cycle = typeof finished !== "number" ? null : readCycles(worktreeState).find((item) => item.number === finished);
          await (ports.commit ?? commitStory)(state.worktree, commitSubject(worktreeState, cycle?.name ?? ctx.title));
          return launcher(root, slice, ports, ctx)("implement", Number(meta.round) || 1, { cycle: after.cycle });
        }
        return completeBuildSeat(root, slice, ports, ctx, session);
      }
    }
    return finishBuildSeat(root, slice, ports, ctx, session);
  }
  if (!steps || !state.story || !existsSync(state.story)) return null;
  // A story the loop's own session still runs isn't ours yet.
  if (meta.agent && meta.agent !== state.agent && !(await confirmDead(ports.agents, meta.agent, (await ports.agents.ref(meta.agent).refresh())?.agent))) {
    // A finished seat held here would be restarted and counted as a stall, so the stall names the agent in the way.
    if (sliceBuildMarkerState(root, slice).marker === MARKERS.implementDone)
      logStall(root, slice, `implement-done held: the story still names agent ${meta.agent}, which is not confirmed dead`);
    return null;
  }

  const launch = launcher(root, slice, ports, ctx);
  const first: LoopStep = meta.track === "diagnose" ? "diagnose" : "plan";
  const step = meta.step as LoopStep | undefined;
  if (!step) return launch(first, 1);
  if (step !== "plan" && step !== "diagnose" && step !== "implement") return null;
  const round = Number(meta.round) || 1;

  const session = state.agent ? (await ports.agents.ref(state.agent).refresh())?.agent : undefined;
  if (session?.status === "running" || session?.status === "initializing") return null;
  const advanced = await finishBuildSeat(root, slice, ports, ctx, session);
  if (advanced) return advanced;
  const buildMarker = sliceBuildMarkerState(root, slice);
  const worktreeState = buildMarker.text;
  const marker = buildMarker.marker;
  // The factory has no `subagentCycles` setting, so it acts as if it were on: round 1 is one parent for the open cycles.
  if (step !== "implement" && (marker === MARKERS.planDone || marker === MARKERS.diagnoseDone)) {
    await recordFactoryExpected(root, slice, worktreeState, ports);
    if (slice.state.story && existsSync(slice.state.story)) recordPlannedPaths(slice.state.story, worktreeState);
    return launch("implement", 1, implementStart(worktreeState, 1, missionSubagentCycles(root, mission)));
  }
  if (step === "implement" && marker === MARKERS.implementDone) {
    const finished = finishedCycles(meta);
    const after = afterImplement(worktreeState, finished);
    if (after.kind === "blocked") return block(root, slice, ports, after.reason);
    const cycle = typeof finished !== "number" ? null : readCycles(worktreeState).find((item) => item.number === finished);
    await (ports.commit ?? commitStory)(state.worktree, commitSubject(worktreeState, cycle?.name ?? ctx.title));
    if (after.kind === "cycle") return launch("implement", round, { cycle: after.cycle });
    // The build gate before QA: a failure relaunches Implement with the list, counted as a restart in this round.
    const gate = await runBuildGate(root, slice, ports);
    if (!Array.isArray(gate)) return gate;
    if (gate.length) {
      writeFileSync(join(sliceDir(root, mission, id), FIX_LIST), `${gateList(gate)}\n`, "utf8");
      return launch("implement", round, { failing: gateList(gate), attempt: state.attempt + 1 });
    }
    // Lean r2: when QA already passed `qa_verdict_head` and the r2 diff only touches tests/specs/docs, skip spawning a full QA seat.
    if (round >= 2 && canSkipQaOnNonUiR2(root, slice)) {
      const head = await worktreeHead(state.worktree);
      writeSliceState(root, mission, id, { phase: "review", seat: null, agent: null, ...(head ? { head } : {}) });
      writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { verdict: TEST_DONE, qa_verdict_head: head || null });
      return { kind: "advanced", slice: id, phase: "review" };
    }
    // The seat that worked build is done; the QA seat gets a fresh agent.
    writeSliceState(root, mission, id, { phase: "test", seat: null, agent: null });
    return { kind: "advanced", slice: id, phase: "test" };
  }
  if (step === "implement" && marker === MARKERS.implementBlocked && wpEnvOnlyBlock(mission, statusSection(worktreeState))) {
    await (ports.commit ?? commitStory)(state.worktree, commitSubject(worktreeState, ctx.title));
    writeFileSync(buildMarker.file, writeMarker(worktreeState, MARKERS.implementDone), "utf8");
    writeSliceState(root, mission, id, { phase: "test", seat: null, agent: null });
    return { kind: "advanced", slice: id, phase: "test" };
  }
  if (marker === MARKERS.diagnoseBlocked || marker === MARKERS.implementBlocked) return block(root, slice, ports, `${step} is blocked.`);
  // No marker and the agent is gone: the same step starts again, told that an earlier session stopped.
  // A subagents parent comes back as a parent, with the cycles still open.
  const turnEnded = !session || (session.status !== "running" && session.status !== "initializing");
  if (turnEnded) {
    const gone = await confirmDead(ports.agents, state.agent, session);
    const ended =
      gone || (step !== "plan" && (session?.status === "idle" || session?.attentionReason === "finished"));
    if (ended) {
      const cycles = meta.cycles === "subagents" ? readCycles(worktreeState).filter((item) => !item.done) : undefined;
      // Work already committed, clean and passing at its head finishes the step instead of a new seat.
      const proven = await finishFromEvidence(root, slice, ports, ctx, session);
      if (proven) return proven;
      // A session that failed on the provider or network: continue in it, or start the step again with no attempt or restart spent.
      const infra = state.agent ? await infraRetry(root, slice, state.agent, session, ports, (ports.now ?? Date.now)()) : null;
      if (infra?.kind === "done") return infra.result;
      if (infra?.kind === "replace") return launch(step, round, { cycles, failing: storedFailing(meta.failing) });
      return launch(step, round, { cycles, attempt: state.attempt + 1, failing: storedFailing(meta.failing) });
    }
  }
  if (step !== "plan") return null;
  const sliceState = sliceFields(root, slice);
  const autoApprovedPlan = state.auto_approved === "plan" || sliceState.auto_approved === "plan";
  const planApprovedOnce = state.plan_approved === "on" || sliceState.plan_approved === "on";
  if (sliceState.hold === PLAN_MARKER_HOLD) {
    return { kind: "waiting", slice: id, why: "plan gate hold: plan-marker" };
  }
  const planAgent = (state.agent ?? meta.agent ?? "").trim();
  const steerKey = planAgent ? planSteerKey(planAgent) : "plan@";
  const sharedHarness = state.worktree ? join(state.worktree, ".harness", "state.md") : "";
  const sharedText = sharedHarness && existsSync(sharedHarness) ? readText(sharedHarness) : "";
  const planInOwn = readSection(worktreeState, "Plan").trim().length > 0;
  const hasPlanSection = planInOwn || (sharedText ? readSection(sharedText, "Plan").trim().length > 0 : false);
  const quickpressAuto = missionAutoApprovePlan(root, mission) && (marker === MARKERS.planDone || hasPlanSection);
  if (quickpressAuto && !autoApprovedPlan) {
    const targetFile = planInOwn ? buildMarker.file : sharedHarness;
    const approvedText = writeMarker(planInOwn ? worktreeState : sharedText, MARKERS.planDone);
    if (targetFile) writeFileSync(targetFile, approvedText, "utf8");
    if (buildMarker.file && buildMarker.file !== targetFile && existsSync(buildMarker.file)) {
      writeFileSync(buildMarker.file, writeMarker(worktreeState, MARKERS.planDone), "utf8");
    }
    writeSliceState(root, mission, id, { approve: null, auto_approved: "plan" });
    writeFrontmatter(state.story, { status: "planning", auto_approved: "plan" });
    if (planAgent) retireAgent(root, slice, planAgent);
    return launch("implement", 1, implementStart(approvedText, 1, missionSubagentCycles(root, mission)));
  }

  const approvedOnce = autoApprovedPlan || planApprovedOnce;
  if (approvedOnce && marker !== MARKERS.planDone && meta.status === "awaiting-approval") {
    writeSliceState(root, mission, id, { hold: PLAN_MARKER_HOLD });
    await ports.steer?.(
      `Slice ${id} hit the plan gate again after approval without plan-done; hold: plan-marker.`,
      mission,
    );
    return { kind: "waiting", slice: id, why: "plan gate hold: plan-marker" };
  }

  // The plan gate: a Plan turn that ended without `plan-done` is the planner asking. One steer per plan agent (`steered: plan@<agent>`);
  // so approval does not re-steer on every tick. Approving is `approve: plan` in slice state.
  if (!planSteeredForAgent(state.steered, planAgent)) {
    const line = `Slice ${id} has a plan waiting for approval. Write \`approve: plan\` in its state.md to approve it.`;
    const steer = ports.steer;
    const delivered = steer && (await Promise.resolve().then(() => steer(line, mission)).catch(() => false)) !== false;
    if (delivered) {
      writeSliceState(root, mission, id, { steered: steerKey });
    }
  }
  if (meta.status !== "awaiting-approval") {
    writeFrontmatter(state.story, { status: "awaiting-approval" });
    return { kind: "waiting", slice: id, why: "its plan awaits approval" };
  }
  if (state.approve !== "plan" || !state.agent || !ports.send) return { kind: "waiting", slice: id, why: "its plan awaits approval" };
  await ports.send(state.agent, APPROVE_MESSAGE);
  writeSliceState(root, mission, id, { approve: null, plan_approved: "on" });
  writeFrontmatter(state.story, { status: "planning" });
  return { kind: "alive", slice: id, agent: state.agent };
}

// An REA scout that failed its test, pack check or review goes back to its own builder seat (evidence capture), never to
// the loop's Implement step. What is open is written to `fix-list.md`, which the next builder seat's prompt lists. Over the
// round cap it stops instead. The tick starts the builder on its next pass.
async function scoutBackToBuild(root: string, slice: FactorySlice, ports: TickPaseo, open: string): Promise<TickResult> {
  const { id, mission, state } = slice;
  const list = open.trim() || "(no detail was given; see `proof.md` and `logs/`)";
  writeFileSync(join(sliceDir(root, mission, id), FIX_LIST), `${list}\n`, "utf8");
  retireAgent(root, slice, state.agent);
  writeSliceState(root, mission, id, { phase: "build", seat: null, agent: null, idle_since: null, build_nudged: false });
  if (state.story && existsSync(state.story)) {
    const nextRound = (Number(frontmatter(readText(state.story)).round) || 1) + 1;
    writeFrontmatter(state.story, { step: "rea-scout", status: "rea-scouting", round: nextRound, agent: null, failing: JSON.stringify(list) });
  }
  // The last QA verdict belongs to the round that just failed: left in place, the next Test phase would read it at once.
  if (state.worktree && existsSync(state.worktree)) {
    const old = sliceVerdictState(root, slice, [TEST_DONE, TEST_FAILED]);
    if (old.marker === TEST_DONE || old.marker === TEST_FAILED) {
      writeFileSync(old.file, writeMarker(old.text, MARKERS.implementDone), "utf8");
    }
  }
  writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { qa_verdict_head: null, verdict: null, qa_nudged: null });
  const stuck = await roundCapGate(root, slice, ports);
  if (stuck) return stuck;
  return { kind: "advanced", slice: id, phase: "build" };
}

// `test` is the QA seat's: it runs the checks the spec names, fills `proof.md`, and writes its verdict on the worktree's
// `## Status` (the same place the loop steps write theirs): `test-done`, or `test-failed` with the failing checks on the
// lines after it. A verdict moves the slice only once the seat's turn has ended. Null while there is no verdict, the seat
// is mid-turn, or this handle can't launch steps: the pass falls through to seat supervision (which starts a QA seat).
export async function leaveTest(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  ctx: Parameters<typeof launchStep>[0]["ctx"],
): Promise<TickResult | null> {
  const { id, mission, state } = slice;
  if (!ports.steps || !state.story || !existsSync(state.story) || !state.worktree) return null;
  // A verdict is read even after the QA seat was cleared (a stall or restart): otherwise the pass would start another
  // Test seat over a verdict that is already written.
  if (state.agent) {
    const session = (await ports.agents.ref(state.agent).refresh())?.agent;
    if (session?.status === "running" || session?.status === "initializing") return null;
  }
  const verdict = sliceVerdictState(root, slice, [TEST_DONE, TEST_FAILED]);
  const harnessFile = verdict.file;
  const worktreeState = verdict.text;
  let { marker } = verdict;
  // With `evidence_check: on`, QA that would run again on a head it already passed is skipped: the slice goes on as if the
  // QA seat had written test-done (pack checks included). The recorded verdict is cleared whenever a QA seat starts, so this
  // only covers a slice that comes back to test with no new commit.
  const reused = marker !== TEST_DONE && marker !== TEST_FAILED && (await qaPassedThisHead(root, slice));
  if (reused) marker = TEST_DONE;
  if (!reused && (marker === TEST_DONE || marker === TEST_FAILED)) {
    // A verdict on a head the branch has moved past says nothing about the current one: it is cleared and QA runs again on
    // the current head, as a new seat (no restart counted).
    const moved = await staleVerdictHead(root, slice);
    if (moved) {
      writeFileSync(harnessFile, writeMarker(worktreeState, MARKERS.implementDone), "utf8");
      retireAgent(root, slice, state.agent);
      writeSliceState(root, mission, id, { seat: null, agent: null, idle_since: null });
      writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { seat_head: null, verdict: null });
      return { kind: "waiting", slice: id, why: `QA's ${marker} covers ${short(moved.seen)}, but the branch head is ${short(moved.now)}; QA runs again` };
    }
  }
  const scout = isReaScout(root, slice);
  if (marker === TEST_DONE) {
    if (!slice.proof) return { kind: "waiting", slice: id, why: "proof.md is empty" };
    // A scout's pack must agree with itself before a review round is spent on it.
    // A scout that proved no gap has no pack: Review checks that claim instead.
    const packed = scout && !scoutProvesNoGap(slice.proof);
    const packProblems = packed ? reaScoutPackProblems(root, slice) : [];
    // Only a pack that otherwise passes is worth the two guard runs.
    if (packed && !packProblems.length) {
      const guard = await reaScoutGuard(root, slice, ports.packGuard);
      if ("waiting" in guard) return { kind: "waiting", slice: id, why: guard.waiting };
      packProblems.push(...guard.problems);
    }
    if (!packProblems.length) {
      // The head QA passed, so Review can tell when commits land after it.
      const head = await worktreeHead(state.worktree);
      writeSliceState(root, mission, id, { phase: "review", seat: null, agent: null, ...(head ? { head } : {}) });
      writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { verdict: TEST_DONE, qa_verdict_head: head || null });
      return { kind: "advanced", slice: id, phase: "review" };
    }
    const detail = ["Evidence pack check (before review):", ...packProblems.map((reason) => `- ${reason}`)].join("\n");
    noteFailedRound(root, slice, "test", detail);
    return scoutBackToBuild(root, slice, ports, detail);
  }
  if (marker !== TEST_FAILED) return null;
  // Back to build as the next Implement round, told what failed. `fix` stays the CI step's.
  const status = statusSection(worktreeState);
  let failing = checkLines(status) || status.split("\n").map((line) => line.trim()).filter(Boolean).slice(1).join("\n");
  const filtered = filterQuickpressTestFailures(root, slice, failing);
  if (filtered.setupOnly) {
    writeFileSync(harnessFile, writeMarker(worktreeState, TEST_DONE), "utf8");
    writeSliceState(root, mission, id, { phase: "review", seat: null, agent: null });
    writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { verdict: TEST_DONE });
    return { kind: "advanced", slice: id, phase: "review" };
  }
  failing = filtered.failing;
  const round = (Number(frontmatter(readText(state.story)).round) || 1) + 1;
  const detail = failing || "(the QA seat gave no detail; see `proof.md`)";
  // Every failing check fails on the base branch too: the environment or an existing test, not this story. Held, no round
  // spent, and the verdict is cleared so a retry runs QA again.
  const onBase = await failsOnBaseGate(root, slice, ports, failing);
  if (onBase) {
    writeFileSync(harnessFile, writeMarker(worktreeState, MARKERS.implementDone), "utf8");
    return onBase;
  }
  noteFailedRound(root, slice, "test", detail);
  if (scout) return scoutBackToBuild(root, slice, ports, detail);
  writeSliceState(root, mission, id, { phase: "build" });
  // Over the round cap the next round doesn't start. The story keeps the round and its failing checks, so a retry
  // relaunches Implement with them.
  const stuck = await roundCapGate(root, slice, ports);
  if (stuck) {
    retireAgent(root, slice, state.agent);
    writeSliceState(root, mission, id, { seat: null, agent: null, idle_since: null });
    writeFrontmatter(state.story, { step: "implement", status: "todo", round, agent: null, failing: JSON.stringify(detail) });
    return stuck;
  }
  return launcher(root, slice, ports, ctx)("implement", round, { failing: detail });
}

// `review` runs the loop's Review step as the reviewer seat. The checklist under `## Review findings` decides, as in the
// loop (`afterReview`): open findings go back to build as the next Implement round, which passes `test` again before the
// next review. A clean review ends in the manager's hands on a scout slice (one steer, `ready: review`, no PR) and moves a
// ship slice to `ship`. Moves only once the reviewer's turn has ended. Null while the reviewer is mid-turn or has written no
// marker, or when this handle can't launch steps: the pass falls through to seat supervision.
export async function leaveReview(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  ctx: Parameters<typeof launchStep>[0]["ctx"],
): Promise<TickResult | null> {
  const { id, mission, state } = slice;
  if (!ports.steps || !state.story || !existsSync(state.story) || !state.worktree || !existsSync(state.worktree)) return null;
  const meta = frontmatter(readText(state.story));
  const launch = launcher(root, slice, ports, ctx);
  const round = Number(meta.round) || 1;
  const reviewMode = missionReviewMode(root, mission) ?? ((await qaVerifiedHead(root, slice)) ? "light" : undefined);
  // With `evidence_check: on`, a Review about to start again on a head that already passed review is skipped: the slice
  // goes on as after that clean review.
  const passed = async () => ((await reviewPassedThisHead(root, slice)) ? cleanReview(root, slice, ports) : null);
  // Test's QA seat cleared the agent: the story's step is still the builder's, so Review starts fresh.
  if (meta.step !== "review") return (await passed()) ?? launch("review", round, { reviewMode });

  const session = state.agent ? (await ports.agents.ref(state.agent).refresh())?.agent : undefined;
  if (session?.status === "running" || session?.status === "initializing") return null;
  // A follow-up slice's Review step writes the shared `.harness/state.md`, not the slice's own file: read whichever holds this
  // reviewer's verdict, or a clean review would never be seen and the slice would sit in review.
  const { text: worktreeState, marker } = sliceVerdictState(root, slice, [MARKERS.reviewDone, MARKERS.reviewFailed]);
  if (marker !== MARKERS.reviewDone && marker !== MARKERS.reviewFailed) {
    const gone = await confirmDead(ports.agents, state.agent, session);
    const ended = gone || session?.status === "idle" || session?.attentionReason === "finished";
    return ended ? ((await passed()) ?? launch("review", round, { attempt: state.attempt + 1, reviewMode })) : null;
  }
  // A review of a head the branch has moved past is not a review of the current one: Review runs again on the current head.
  // Not a restart of a dead step, so no restart is counted.
  const moved = await staleVerdictHead(root, slice);
  if (moved) {
    retireAgent(root, slice, state.agent);
    const relaunched = await launcher(root, { ...slice, state: { ...state, agent: "" } }, ports, ctx)("review", round, { reviewMode });
    return relaunched.kind === "restarted"
      ? relaunched
      : { kind: "waiting", slice: id, why: `the review covers ${short(moved.seen)}, but the branch head is ${short(moved.now)}` };
  }
  const maxRounds = factoryReviewRounds(root, slice, meta.memory_arm);
  const reviewRound = reviewRoundOf(meta);
  const after = afterReview(worktreeState, marker, reviewRound, maxRounds);
  if (after.kind === "blocked") return block(root, slice, ports, after.reason);
  if (after.kind === "fix") {
    // Review round 2 has ended and round 3 is about to start: tell the manager before it spends anything.
    if (reviewRound + 1 === ROUND_NUDGE_AT) await sliceNudge(slice, ports, reviewRound + 1);
    writeFrontmatter(state.story, { review_round: reviewRound + 1 });
    // A second Review that finds problems twice is an exception: the person is alerted instead of another fix round.
    if (meta.second_review) {
      const blocks = (Math.floor(Number(meta.second_review_blocks)) || 0) + 1;
      writeFrontmatter(state.story, { second_review: null, second_review_blocks: blocks });
      writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { second_review_result: "blocked", second_review_result_sha: (await worktreeHead(state.worktree)) || null });
      // A build round can't push onto an open PR, so findings on a PR's recheck go to a person too.
      if (blocks >= 2 || state.pr) return blockSliceWithAlert(root, slice, ports, "second-review", "The second Review still has findings after a fix round; read them in the worktree.");
    }
    recordFactoryReviewFailed(root, slice, reviewRound, worktreeState);
    noteFailedRound(root, slice, "review", openFindings(worktreeState));
    await noteReviewed(root, slice, openFindings(worktreeState));
    if (isReaScout(root, slice)) return scoutBackToBuild(root, slice, ports, openFindings(worktreeState));
    writeSliceState(root, mission, id, { phase: "build" });
    const stuck = await roundCapGate(root, slice, ports);
    if (stuck) {
      retireAgent(root, slice, state.agent);
      writeSliceState(root, mission, id, { seat: null, agent: null, idle_since: null });
      writeFrontmatter(state.story, { step: "implement", status: "todo", round: round + 1, agent: null });
      return stuck;
    }
    return launch("implement", round + 1);
  }
  // The head this clean review covers, so a Review that would start again on it is skipped (`evidence_check: on` only).
  if (evidenceCheckOn(root, mission)) {
    const head = await worktreeHead(state.worktree);
    if (head) writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { review_done_head: head });
  }
  // A ship slice whose branch touches the repo's high-risk paths gets a second Review before it goes on to ship.
  const second = await factorySecondReview(root, slice, ports, launch);
  if (second) return second;
  return cleanReview(root, slice, ports);
}

// What a clean review leads to: a scout waits on the manager (an REA scout closes audit-done, or goes back to Test when
// commits landed after QA), a ship slice goes on to ship.
async function cleanReview(root: string, slice: FactorySlice, ports: TickPaseo): Promise<TickResult> {
  const { id, mission, state } = slice;
  if (slice.state.kind === "scout" || slice.state.kind === "scout-fix") {
    if (isReaScout(root, slice)) {
      // An REA scout's pack is proven by QA, not by Review: commits that landed after QA passed send it back to Test.
      const head = await worktreeHead(state.worktree);
      const verdictHead = (sliceFields(root, slice).qa_verdict_head ?? "").trim();
      if (head && verdictHead && head !== verdictHead) {
        const reviewed = sliceVerdictState(root, slice, [MARKERS.reviewDone, MARKERS.reviewFailed]);
        writeFileSync(reviewed.file, writeMarker(reviewed.text, MARKERS.implementDone), "utf8");
        writeSliceState(root, mission, id, { phase: "test", seat: null, agent: null });
        writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { qa_verdict_head: null, verdict: null });
        return { kind: "advanced", slice: id, phase: "test" };
      }
    }
    // QuickPress REA scouts/audit follow-ups may not close without a passing evidence pack. One that has it is finished:
    // it closes audit-done (phase done, run off) on the head that was reviewed and proven, and the manager is told the
    // product slice can start. Other scouts wait on the manager at ready: review.
    if (isReaScout(root, slice)) {
      const packHold = await quickpressReaReviewGate(root, slice, ports);
      if (packHold) return packHold;
      const head = await worktreeHead(state.worktree);
      writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), {
        verdict: "audit-done",
        reviewed_head: head || null,
        proven_head: head || sliceFields(root, slice).proven_head || null,
        qa_verdict_head: null,
      });
      retireAgent(root, slice, state.agent);
      writeSliceState(root, mission, id, { phase: "done", run: false, ready: "ci", seat: null, agent: null, idle_since: null });
      writeFrontmatter(state.story, { status: "audit-done", step: "rea-scout", agent: null, failing: null });
      await ports.steer?.(`Slice ${id} passed review: REA scout audit-done at ${head ? short(head) : "an unknown head"}. Start the product slice when ready.`, mission);
      return { kind: "advanced", slice: id, phase: "done" };
    }
    // The manager hears once: `ready` takes the slice out of the runnable set, so no later pass steers again.
    await ports.steer?.(`Slice ${id} passed review and is ready for you. Nothing was pushed and no PR was opened.`, mission);
    // The reviewer is done: the slice no longer has a seat at work, so nothing reads it as mid-review.
    retireAgent(root, slice, state.agent);
    writeSliceState(root, mission, id, { ready: "review", seat: null, agent: null, idle_since: null });
    return { kind: "waiting", slice: id, why: "it is ready for the manager" };
  }
  writeSliceState(root, mission, id, { phase: "ship", seat: null, agent: null });
  return { kind: "advanced", slice: id, phase: "ship" };
}

// The id of an agent the daemon lists as working in `cwd`, whoever started it (a seat the manager messaged counts); undefined
// when none is, or the daemon has no list. A failing lookup finds nothing, so it never stalls a slice.
async function seatInWorktree(ports: TickPaseo, cwd: string) {
  try {
    const listed = await ports.agents.list?.({ filter: { includeArchived: false }, page: { limit: 200 } });
    return listed?.entries.find(({ agent }) => agent.cwd && resolve(agent.cwd) === resolve(cwd) && !agent.archivedAt && (agent.status === "running" || agent.status === "initializing"))?.agent.id;
  } catch {
    return undefined;
  }
}

const FINISH_MERGE = "Finish or abort the merge in its worktree, then clear `ready`.";

// `ship` is the plugin's, with no agent but the Fix step: it opens the PR once (recording `pr`), then watches CI with
// `ciAction(..., false)`. The repo's `autoMerge` is never read and nothing here can merge; the human does. A failing head
// launches the loop's Fix step as the builder (counted in the story's `fix_attempts`, the head kept in `fixed_sha`, as the
// loop does), and its `fix-done` is pushed once. Green CI is the end: one steer and `ready: ci`, which takes the slice out
// of the runnable set. Null while a Fix agent is mid-turn, or when this handle can't launch steps: the pass falls through.
export async function leaveShip(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  ctx: Parameters<typeof launchStep>[0]["ctx"],
  knownPr: PrStatus | null | undefined = undefined,
): Promise<TickResult | null> {
  const { id, mission, state } = slice;
  if (!ports.steps || !state.story || !existsSync(state.story) || !state.worktree || !existsSync(state.worktree)) return null;
  const meta = frontmatter(readText(state.story));
  const stateFile = sliceHarnessPath(root, slice);
  const worktreeState = readText(stateFile);
  const { marker } = readMarker(worktreeState);

  // The policy's push check on the story's added lines, run by the git helper just before it pushes. A refusal blocks the slice
  // here and the helper's PushRefused ends the step, so the block is what the pass returns.
  let refused: TickResult | null = null;
  const guardrails = ports.guardrails;
  const beforePush = guardrails
    ? async () => {
        const violation = await pushViolation(guardrails.home, slicePolicyPath(slice), state.worktree, ctx.base);
        if (!violation) return true;
        refused = await blockSliceOnGuardrail(root, slice, ports, violation);
        return false;
      }
    : undefined;

  // A seat that is still working here may be mid-merge: ship once it stops, never over its half-done work.
  const shipSeat = !state.pr || marker === MARKERS.fixDone ? await seatInWorktree(ports, state.worktree) : undefined;
  if (shipSeat) return { kind: "waiting", slice: id, why: `a seat is still working in its worktree (${shipSeat})` };

  // The high-risk files changed since the second Review passed: back to review before anything opens or reports ready.
  const held = await secondReviewShipHold(root, slice, () => launcher(root, slice, ports, ctx));
  if (held) return held;

  if (!state.pr) {
    const maxRounds = factoryReviewRounds(root, slice, meta.memory_arm);
    const after = marker ? afterReview(worktreeState, marker, reviewRoundOf(meta), maxRounds) : null;
    const ticket = sliceTicket(slice);
    try {
      const pr = await (ports.openPr ?? openStoryPr)(state.worktree, {
        id: ticket || id,
        title: ctx.title,
        jira: Boolean(ticket),
        branch: meta.branch || ctx.branch,
        base: ctx.base,
        subject: commitSubject(worktreeState, "Commit remaining changes"),
        unfixed: after?.kind === "pr" ? after.unfixed : [],
        // With a local full suite, the PR opens as a draft and goes ready once the suite passes on its head.
        ...(missionE2e(root, mission) ? { draft: true } : {}),
      }, beforePush);
      if (!pr) {
        await ports.steer?.(`Slice ${id} has nothing to ship: its work is already on ${ctx.base}.`, mission);
        writeSliceState(root, mission, id, { ready: "ci" });
        return { kind: "waiting", slice: id, why: "it has nothing to ship" };
      }
      writeSliceState(root, mission, id, { pr: String(pr.number) });
      writeFrontmatter(state.story, { status: "pr-open", pr: pr.number, ci: "pending" });
      return { kind: "waiting", slice: id, why: `PR #${pr.number} is open` };
    } catch (error) {
      if (error instanceof PushRefused && refused) return refused;
      if (error instanceof UnresolvedMerge) return block(root, slice, ports, `${error.message}.`, FINISH_MERGE, false);
      return { kind: "waiting", slice: id, why: `could not open the PR: ${failureText(error)}` };
    }
  }

  const fixer = state.agent ? (await ports.agents.ref(state.agent).refresh())?.agent : undefined;
  const fixing = marker === "fix-running";
  if (fixing && (fixer?.status === "running" || fixer?.status === "initializing")) return null;
  const cwd = state.worktree;
  if (marker === MARKERS.fixDone) {
    try {
      await (ports.push ?? pushStoryFix)(cwd, commitSubject(worktreeState, "Fix failing CI checks"), beforePush);
    } catch (error) {
      if (error instanceof PushRefused && refused) return refused;
      if (error instanceof UnresolvedMerge) return block(root, slice, ports, `${error.message}.`, FINISH_MERGE, false);
      return { kind: "waiting", slice: id, why: `could not push the CI fix: ${failureText(error)}` };
    }
    // The fix is out: the marker no longer says fix-done, so the next pass doesn't push it again.
    writeFileSync(stateFile, writeMarker(worktreeState, MARKERS.prDone), "utf8");
    writeSliceState(root, mission, id, { seat: null, agent: null });
  }

  const pr = knownPr ?? (await (ports.prStatus ?? prStatus)(cwd, state.pr));
  if (!pr) return { kind: "waiting", slice: id, why: `PR #${state.pr} can't be read` };
  // The local full browser suite runs on the PR head alongside GitHub CI and posts its result as a commit status, which the
  // CI watch below reads like any check.
  const open = pr.state !== "merged" && pr.state !== "closed";
  const suite = open ? await shipSuite(root, slice, ports, { number: String(pr.number), headSha: pr.headSha }) : ({ state: "off" } as const);
  const suiteContext = missionE2e(root, mission)?.context;
  const watch = { fixedSha: meta.fixed_sha ?? null, attempts: Number(meta.fix_attempts) || 0 };
  // quickpress-rea: GitHub Actions is never the fix target — local CI @ PR head gates merge (`max_fixes` default 0).
  const maxFixes =
    mission === QUICKPRESS_REA_MISSION ? quickpressReaMissionMaxFixes(root) : (repoMaxFixes(cwd) ?? DEFAULT_LOOP_CONFIG.maxFixes);
  const action = ciAction(pr, watch, maxFixes, false);
  const launch = launcher(root, slice, ports, ctx);
  const round = Number(meta.round) || 1;
  const failing = async () => {
    const report = await (ports.failureReport ?? failureReport)(cwd, pr.failing);
    // The suite's failing tests, which no GitHub log holds.
    return suite.state === "failed" && pr.failing.some((check) => check.name === suiteContext) ? `${report}\n\n${suite.report}` : report;
  };
  // A PR that can't merge as it stands is the manager's to sort out: no Fix agent, no "ready" report.
  if (pr.conflicting && pr.state !== "merged" && pr.state !== "closed") {
    const why = `PR #${pr.number} conflicts with its base and needs the branch updated`;
    if (state.ready !== "ci") {
      await ports.steer?.(`Slice ${id}: ${why}. PR ${pr.url} needs you.`, mission);
      writeSliceState(root, mission, id, { ready: "ci" });
    }
    return { kind: "waiting", slice: id, why };
  }
  // A Fix agent that died mid-step starts again on the same head, not as a new attempt (never on quickpress-rea).
  if (
    mission !== QUICKPRESS_REA_MISSION &&
    fixing &&
    action.kind === "wait" &&
    action.ci === "failing" &&
    (await confirmDead(ports.agents, state.agent, fixer))
  ) {
    return launch("fix", round, { attempt: state.attempt + 1, failing: await failing() });
  }
  const ci = "ci" in action ? action.ci : null;
  if (ci && meta.ci !== ci) writeFrontmatter(state.story, { ci });
  if (action.kind === "fix") {
    writeFrontmatter(state.story, { fixed_sha: action.headSha, fix_attempts: action.attempt });
    return launch("fix", round, { failing: await failing() });
  }
  if (action.kind === "closed") return block(root, slice, ports, `PR #${pr.number} was closed without merging.`);
  if (action.kind === "merged") {
    const e2e = missionE2e(root, mission);
    if (e2e?.mergeFullEvery) noteMergeForFullSuite(root, mission, e2e.mergeFullEvery);
    writeSliceState(root, mission, id, { ready: "ci" });
    return { kind: "waiting", slice: id, why: `PR #${pr.number} is merged` };
  }
  if (action.kind === "skip" || action.kind === "give-up") {
    if (state.ready !== "ci") {
      await ports.steer?.(`Slice ${id}: ${action.reason}. PR ${pr.url} needs you.`, mission);
      writeSliceState(root, mission, id, { ready: "ci" });
    }
    return { kind: "waiting", slice: id, why: action.reason };
  }
  if (action.kind === "wait" && action.ci === "green") {
    // CI alone is not green enough: the suite's status may not be posted yet (setup down, another run on the site).
    if (suite.state === "running" || suite.state === "waiting") return { kind: "waiting", slice: id, why: `CI is green; ${suite.why}` };
    // A failed suite whose status never reached GitHub: post it again, so the next pass starts the Fix step.
    if (suite.state === "failed") {
      await (ports.e2e ?? defaultE2ePorts).postStatus(cwd, pr.headSha, "failure", suiteContext ?? "e2e-local", suite.why).catch(() => undefined);
      return { kind: "waiting", slice: id, why: `the full suite failed: ${suite.why}` };
    }
    if (suite.state === "passed") {
      if (state.ready !== "ci") {
        await (ports.e2e ?? defaultE2ePorts).markReady(cwd, String(pr.number)).catch(() => undefined);
        await ports.steer?.(`Slice ${id} is ready for you: PR ${pr.url} is open, CI is green and the full browser suite passed locally (${suite.why}). It is not merged.`, mission);
        writeSliceState(root, mission, id, { ready: "ci" });
      }
      return { kind: "waiting", slice: id, why: "CI and the full suite are green and the PR awaits a merge" };
    }
    if (state.ready !== "ci") {
      await ports.steer?.(`Slice ${id} is ready for you: PR ${pr.url} is open and CI is green. It is not merged.`, mission);
      writeSliceState(root, mission, id, { ready: "ci" });
    }
    return { kind: "waiting", slice: id, why: "CI is green and the PR awaits a merge" };
  }
  return { kind: "waiting", slice: id, why: `CI is ${action.kind === "wait" ? action.ci : "unknown"}` };
}
