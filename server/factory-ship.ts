import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { ROUND_NUDGE_AT } from "../shared/round-nudge";
import { MARKERS, afterReview, commitSubject, readMarker, writeMarker } from "../shared/story-method";
import { ciAction } from "./ci-watch";
import { block, blockSliceOnGuardrail, blockSliceWithAlert } from "./factory-block";
import { defaultE2ePorts, missionE2e, noteMergeForFullSuite, shipSuite } from "./factory-e2e";
import { evidenceCheckOn } from "./factory-evidence";
import { sliceDir, writeSliceState } from "./factory-layout";
import { factoryReviewRounds, recordFactoryReviewFailed } from "./factory-memory";
import { reviewRoundOf, scoutBackToBuild, sliceIsScout, sliceNudge, sliceTicket } from "./factory-phases";
import { confirmDead, launcher } from "./factory-seat-launch";
import {
  missionReviewMode,
  noteReviewed,
  qaVerifiedHead,
  readText,
  retireAgent,
  reviewPassedThisHead,
  short,
  sliceFields,
  sliceHarnessPath,
  sliceVerdictState,
  staleVerdictHead,
  worktreeHead,
} from "./factory-seat-state";
import { factorySecondReview, secondReviewShipHold } from "./factory-second-review";
import { noteFailedRound, openFindings, roundCapGate } from "./factory-stuck-cap";
import type { TickPaseo, TickResult } from "./factory-tick";
import { pushViolation, slicePolicyPath } from "./guardrail-calls";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { missionHooks } from "./mission-hooks";
import { type PrStatus, failureReport, prStatus } from "./pr-checks";
import { repoMaxFixes } from "./repo-pipeline";
import { failureText, openStoryPr, PushRefused, pushStoryFix, UnresolvedMerge } from "./story-git";
import type { launchStep } from "./story-steps";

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
    if (sliceIsScout(root, slice)) return scoutBackToBuild(root, slice, ports, openFindings(worktreeState));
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
    if (sliceIsScout(root, slice)) {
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
    if (sliceIsScout(root, slice)) {
      const packHold = await missionHooks(slice.mission)?.reviewGate?.(root, slice, ports);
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
  // A mission may fix the max: its own local CI at the PR head gates merge, not GitHub Actions.
  const hooks = missionHooks(mission);
  const maxFixes = hooks?.maxFixes?.(root) ?? repoMaxFixes(cwd) ?? DEFAULT_LOOP_CONFIG.maxFixes;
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
  // A Fix agent that died mid-step starts again on the same head, not as a new attempt (unless the mission keeps it dead).
  if (
    !hooks?.keepDeadFix &&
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
