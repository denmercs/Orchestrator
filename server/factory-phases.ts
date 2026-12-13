// size-ceiling: 1306
import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { type FactorySlice, TICKET_KEY } from "../shared/factory";
import { pipelineSettings } from "../shared/pipeline";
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
import { readFactory, sliceDir, writeSliceState } from "./factory-layout";
import { alsoReport, toHuman } from "./factory-report";
import type { TickPaseo, TickResult } from "./factory-tick";
import { APPROVE_MESSAGE } from "./gate-actions";
import { storyCost } from "./context-telemetry";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { storyCap, type ReadCost } from "./initiative-loop";
import { type PrStatus, failureReport, prStatus } from "./pr-checks";
import { repoMaxFixes, repoPipelineConfig } from "./repo-pipeline";
import { commitStory, failureText, openStoryPr, pushStoryFix } from "./story-git";
import { launchStep, nudgePrompt } from "./story-steps";
import { budgetMoney } from "../shared/stats-strip";
import { ROUND_NUDGE_AT, roundNudgeDetail, roundNudgeDue, roundNudgeLine } from "../shared/round-nudge";
import { maybeRoundNudge } from "./round-nudge";
import {
  filterQuickpressTestFailures,
  isReaScout,
  quickpressReaUsesBuildSeat,
  quickpressReaMissionMaxFixes,
  quickpressReaReviewGate,
  quickpressSeatLines,
  reaScoutGuard,
  reaScoutPackProblems,
} from "./quickpress-rea-factory";
import { QUICKPRESS_REA_MISSION } from "./mission-models";
import { setupGate } from "./factory-preflight";
import { defaultE2ePorts, e2eBusyFor, missionE2e, noteMergeForFullSuite, shipSuite } from "./factory-e2e";
import { buildGateProblems } from "./factory-build-gate";
import { sliceHarnessStateFile } from "./factory-slice-harness";
import { buildEvidence, evidenceCheckOn, evidenceCommand, evidenceProofLine } from "./factory-evidence";
import { infraRetry } from "./factory-infra";
import { failsOnBaseGate, noteFailedRound, noteRespawn, openFindings, roundCapGate, shipProvenLines } from "./factory-stuck-cap";
import { guardMissionSeat, missionModelsApply, missionStepModel, type MissionModel } from "./mission-models";
import { profilesFromConfigGet, type AgentProfile } from "../shared/agent-runner";

const execFileAsync = promisify(execFile);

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
  if (!labels || labels.kind !== "factory-seat") return false;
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

// What a scout sent back to build still has open, in its slice folder; the next builder seat's prompt lists it.
export const FIX_LIST = "fix-list.md";

async function headSha(cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd, timeout: 60_000, maxBuffer: 1024 * 1024 });
  return stdout.trim();
}

export async function finishBuildSeat(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  ctx: { title: string },
  session?: SeatAgent | null,
): Promise<TickResult | null> {
  const { id, mission, state } = slice;
  if (state.phase !== "build" || !state.worktree || !existsSync(state.worktree)) return null;
  if (!buildDoneSignal(slice, session)) return null;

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
  const gate = await (ports.buildGate ?? buildGateProblems)(root, slice);
  if (gate.length) return buildGateHold(root, slice, ports, session, gate, head);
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
  const add = (before: string) => [before.trimEnd(), line].filter(Boolean).join("\n") + "\n";
  writeFileSync(proofFile, add(text), "utf8");
  const advanced = await finishBuildSeat(root, { ...slice, proof: add(slice.proof) }, ports, ctx, session);
  if (advanced) {
    await alsoReport(ports, `Slice ${slice.id}: its build seat stopped without build-done, but the worktree proves it (${verdict.facts.head.slice(0, 7)}, ${verdict.facts.ahead} commits, clean, specs pass). It went on to test with no new seat.`, slice.mission);
    await Promise.resolve(ports.steer?.(`Slice ${slice.id} advanced to test from worktree evidence at ${verdict.facts.head.slice(0, 7)}; no seat was restarted.`, slice.mission)).catch(() => undefined);
  }
  return advanced;
}

// The build gate failed: the builder gets the list (in `fix-list.md`, and as a message when its session is still there) and
// must write a new `build-done` after fixing it. No round is spent.
async function buildGateHold(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  session: SeatAgent | undefined | null,
  problems: string[],
  head: string,
): Promise<TickResult> {
  const dir = sliceDir(root, slice.mission, slice.id);
  const list = gateList(problems);
  writeFileSync(join(dir, FIX_LIST), `${list}\n`, "utf8");
  writeFrontmatter(join(dir, "state.md"), { build_done_seen: String(buildDoneCount(slice.proof)), gate_head: head || null });
  if (slice.state.agent && ports.send && session) {
    const ask = `${list}\nFix only these, commit, then write a new \`build-done\` line in this slice's \`proof.md\`.`;
    await ports.send(slice.state.agent, nudgePrompt(ask)).catch(() => undefined);
  }
  return { kind: "waiting", slice: slice.id, why: `the build gate found ${problems.length} problem(s) before QA` };
}

// A failed review's findings and the head it reviewed, so the next review checks those findings and the changes since,
// instead of reading the whole story fresh and finding new things each round.
export const REVIEW_LAST = "review-last.md";

export async function noteReviewed(root: string, slice: FactorySlice, findings: string): Promise<void> {
  const dir = sliceDir(root, slice.mission, slice.id);
  let head = "";
  try {
    head = await headSha(slice.state.worktree);
  } catch {
  }
  writeFileSync(join(dir, REVIEW_LAST), `${findings.trim() || "(the review gave no open items)"}\n`, "utf8");
  writeFrontmatter(join(dir, "state.md"), { reviewed_head: head || null });
}

// The extra lines a reviewer gets on a re-review: last round's findings and the diff to read. Empty on a first review.
export function deltaReviewLines(home: string): string[] {
  const findings = readText(join(home, REVIEW_LAST)).trim();
  if (!findings) return [];
  const head = frontmatter(readText(join(home, "state.md"))).reviewed_head;
  return [
    "This is a re-review. The last review left these findings open:",
    findings,
    head
      ? `The builder's changes since that review: \`git diff ${head}..HEAD\` in the worktree.`
      : "The last reviewed commit is unknown; read the changes since the last review from the slice branch log.",
    "First check each finding above: mark it fixed or keep it open, with why. Raise a new blocking finding only for lines changed since that review, or for something that makes the story fail its acceptance criteria; anything else is non-blocking. Do not re-review unchanged work for new problems.",
  ];
}

export const gateList = (problems: string[]) =>
  ["Build gate (checked by the plugin before QA):", ...problems.map((problem) => `- ${problem}`)].join("\n");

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
    await ports.send(agentId, nudgePrompt("Write `build-done` in your slice `proof.md` after you commit on the slice branch, or say the build is done.")).catch(() => undefined);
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

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

function sliceHarnessPath(root: string, slice: FactorySlice): string {
  const fields = frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md")));
  return sliceHarnessStateFile(slice.state.worktree, slice.id, fields);
}

export const PLAN_MARKER_HOLD = "plan-marker";

export function planSteerKey(agentId: string): string {
  return `plan@${agentId}`;
}

export function planSteeredForAgent(steered: string, agentId: string): boolean {
  if (!steered) return false;
  if (agentId && steered === planSteerKey(agentId)) return true;
  return steered === "plan";
}

/** Build-step marker: follow-ups read isolated harness state, then fall back to shared `.harness/state.md` (planners often write there). */
export function sliceBuildMarkerState(root: string, slice: FactorySlice): { file: string; text: string; marker: string | null } {
  const fields = sliceFields(root, slice);
  const worktree = slice.state.worktree;
  if (!worktree) return { file: "", text: "", marker: null };
  const own = sliceHarnessStateFile(worktree, slice.id, fields);
  const ownText = readText(own);
  const ownMarker = readMarker(ownText).marker;
  const stepMarkers: string[] = [MARKERS.planDone, MARKERS.diagnoseDone, MARKERS.implementDone];
  if (ownMarker && stepMarkers.includes(ownMarker)) return { file: own, text: ownText, marker: ownMarker };
  if ((fields.follow_up_of ?? "").trim()) {
    const shared = join(worktree, ".harness", "state.md");
    if (shared !== own && existsSync(shared)) {
      const sharedText = readText(shared);
      const sharedMarker = readMarker(sharedText).marker;
      if (sharedMarker && stepMarkers.includes(sharedMarker)) return { file: shared, text: sharedText, marker: sharedMarker };
    }
  }
  return { file: own, text: ownText, marker: ownMarker || null };
}

const sliceFields = (root: string, slice: FactorySlice) => frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md")));

// The verdict file to act on and its text. A follow-up slice reads its own file (`.harness/factory-slices/<id>/state.md`), but
// the loop's steps (Review, Implement) still write `.harness/state.md`: when its own file holds none of `accepted` and the
// shared one does, written since this seat started, the shared one is the seat's verdict. Without a start stamp (a seat from
// before the stamp) only a review verdict is trusted there, since launching Review overwrites that file with `review-running`.
export function sliceVerdictState(root: string, slice: FactorySlice, accepted: string[]): { file: string; text: string; marker: string } {
  const fields = sliceFields(root, slice);
  const own = sliceHarnessStateFile(slice.state.worktree, slice.id, fields);
  const ownText = readText(own);
  const ownMarker = readMarker(ownText).marker;
  const result = { file: own, text: ownText, marker: ownMarker };
  if (!(fields.follow_up_of ?? "").trim() || accepted.includes(ownMarker)) return result;
  const shared = join(slice.state.worktree, ".harness", "state.md");
  if (shared === own || !existsSync(shared)) return result;
  const sharedText = readText(shared);
  const sharedMarker = readMarker(sharedText).marker;
  if (!accepted.includes(sharedMarker)) return result;
  const started = Date.parse(fields.seat_started ?? "");
  const fresh = Number.isFinite(started)
    ? statSync(shared).mtimeMs >= started - 2_000
    : sharedMarker === MARKERS.reviewDone || sharedMarker === MARKERS.reviewFailed;
  return fresh ? { file: shared, text: sharedText, marker: sharedMarker } : result;
}

// Agents the tick has replaced on this slice. They may still be idle in the daemon, so the spawn guard must not adopt one back.
const RETIRED_KEEP = 20;
export function retiredAgents(root: string, slice: FactorySlice): Set<string> {
  return new Set((sliceFields(root, slice).retired_agents ?? "").split(",").map((id) => id.trim()).filter(Boolean));
}

export function retireAgent(root: string, slice: FactorySlice, agentId: string | null | undefined): void {
  if (!agentId) return;
  const file = join(sliceDir(root, slice.mission, slice.id), "state.md");
  if (!existsSync(file)) return;
  const ids = [...retiredAgents(root, slice)].filter((id) => id !== agentId);
  ids.push(agentId);
  writeFrontmatter(file, { retired_agents: ids.slice(-RETIRED_KEEP).join(",") });
}

type ListedAgent = { id: string; status?: string; archivedAt?: string | null; labels?: Record<string, string> };

// A live seat agent the daemon lists for this slice that the slice state may not name (a start whose id was never recorded,
// or a seat a second tick started). `seat`, `phase`, `step` and `round` narrow the match when the agent carries that label.
// `idle` counts an idle agent as live: a QA seat between turns still owns the phase. Retired agents never match. A missing or
// failing list matches nothing, so a broken lookup never stalls a slice.
export async function listedSeatAgent(
  root: string,
  slice: FactorySlice,
  ports: TickPaseo,
  match: { seat?: string; phase?: string; step?: string; round?: string; idle?: boolean; labels?: Record<string, string>; exclude?: string[] },
): Promise<string | undefined> {
  if (!ports.agents.list) return undefined;
  let entries: { agent: ListedAgent }[];
  try {
    entries = (await ports.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } })).entries as { agent: ListedAgent }[];
  } catch {
    return undefined;
  }
  const skip = new Set([...retiredAgents(root, slice), ...(match.exclude ?? [])]);
  const statuses = new Set(["running", "initializing", ...(match.idle ? ["idle"] : [])]);
  const found = entries.find(({ agent }) => {
    const labels = agent.labels;
    if (!labels || labels.kind !== "factory-seat" || skip.has(agent.id) || agent.archivedAt || !statuses.has(agent.status ?? "")) return false;
    if ((labels["factory-slice"] ?? labels.slice) !== slice.id) return false;
    const mission = labels["factory-mission"] ?? labels.mission;
    if (mission && mission !== slice.mission) return false;
    if (match.seat && labels.seat && labels.seat !== match.seat) return false;
    if (match.phase && labels["factory-phase"] && labels["factory-phase"] !== match.phase) return false;
    if (match.step && labels["loop-step"] && labels["loop-step"] !== match.step) return false;
    if (match.round && labels["loop-round"] && labels["loop-round"] !== match.round) return false;
    if (match.labels && Object.entries(match.labels).some(([key, value]) => labels[key] !== value)) return false;
    return true;
  });
  return found?.agent.id;
}

export async function worktreeHead(worktree: string): Promise<string> {
  if (!worktree || !existsSync(worktree)) return "";
  try {
    return await headSha(worktree);
  } catch {
    return "";
  }
}

// Stamps a seat's start: when, and the head it starts on, so its verdict can be checked against the branch head later.
// A QA seat also clears the last QA verdict copied into the slice state, so only this seat's verdict is read.
export async function noteSeatStart(root: string, slice: FactorySlice, seat: string): Promise<void> {
  const file = join(sliceDir(root, slice.mission, slice.id), "state.md");
  if (!existsSync(file)) return;
  const head = await worktreeHead(slice.state.worktree);
  writeFrontmatter(file, {
    seat_started: new Date().toISOString(),
    seat_head: head || null,
    ...(head ? { head } : {}),
    ...(seat === "qa" ? { verdict: null } : {}),
  });
}

// The head a QA or review seat started on and the branch head now, when they differ: its verdict covers a stale commit.
// Null when they match or either is unknown (a seat from before the stamp, or no git).
export async function staleVerdictHead(root: string, slice: FactorySlice): Promise<{ seen: string; now: string } | null> {
  const seen = (sliceFields(root, slice).seat_head ?? "").trim();
  if (!seen) return null;
  const now = await worktreeHead(slice.state.worktree);
  return now && now !== seen ? { seen, now } : null;
}

const short = (sha: string) => sha.slice(0, 8);

// Same-head skips (`evidence_check: on` only): QA's test-done recorded for the branch head now (`verdict` and
// `qa_verdict_head` in the slice state, written when Test passed).
export async function qaPassedThisHead(root: string, slice: FactorySlice): Promise<boolean> {
  if (!evidenceCheckOn(root, slice.mission)) return false;
  const fields = sliceFields(root, slice);
  const recorded = (fields.qa_verdict_head ?? "").trim();
  if ((fields.verdict ?? "").trim() !== TEST_DONE || !recorded) return false;
  return recorded === (await worktreeHead(slice.state.worktree));
}

// A clean review recorded for the branch head now (`review_done_head`, written when a review passed).
export async function reviewPassedThisHead(root: string, slice: FactorySlice): Promise<boolean> {
  if (!evidenceCheckOn(root, slice.mission)) return false;
  const recorded = (sliceFields(root, slice).review_done_head ?? "").trim();
  return Boolean(recorded) && recorded === (await worktreeHead(slice.state.worktree));
}

// The QA seat's verdicts. Local to the factory: the loop never reads them, so `MARKERS` doesn't list them.
export const TEST_DONE = "test-done";
export const TEST_FAILED = "test-failed";

// The question that points a fresh agent back at what the slice is for.
export const REFOCUS = "Does this step still serve the spec, the mission outcome and the project intent? If not, stop and say so in `proof.md`, and do not widen the change.";

// The builder's guard for proving a test: undoing a fix by hand must not take uncommitted work with it.
export const UNDO_GUARD =
  "When you re-verify a test by undoing a fix, undo only that change by hand. Never run a whole-file `git checkout`, `git restore` or `git stash` on a file with uncommitted work.";

// The builder's rule after a failed check: find the cause in the evidence before changing code, instead of guessing a fix.
// The same check failing again with no new `Diagnosis:` line counts as no progress (see `noteFailedRound`).
export const DIAGNOSIS_LINE =
  "Before you change code for a failing check, write one `Diagnosis: <cause> (<logs/file>)` line in this slice's `proof.md` that names the saved error context, trace, DOM snapshot or log showing the cause. If the evidence can't show the cause, add a probe or logging that captures it this round instead of guessing a fix. The same check failing again with no new Diagnosis line stops the slice as no progress.";

export const refocusLines =(mission: string, project: string) => [`Mission outcome: ${mission}`, `Project intent: ${project}`, REFOCUS];

type Session = { status?: string; archivedAt?: string | null } | undefined | null;

const isDead = (session: Session) =>
  !session || Boolean(session.archivedAt) || session.status === "closed" || session.status === "error";

const LIVE = new Set(["running", "initializing", "idle"]);

// Whether a session the first read called dead really is. One empty or stale daemon answer would start a second agent in the
// same worktree, so a dead read is read once more and the agent list is checked; a read or list that throws isn't a
// confirmation, the next tick decides. No agent id has nothing to confirm.
export async function confirmDead(agents: TickPaseo["agents"], id: string | null | undefined, first: Session): Promise<boolean> {
  if (!isDead(first)) return false;
  if (!id) return true;
  try {
    if (!isDead((await agents.ref(id).refresh())?.agent)) return false;
    const listed = await agents.list?.({ filter: { includeArchived: false }, page: { limit: 200 } });
    const entry = listed?.entries.find((item) => item.agent.id === id)?.agent;
    return !entry || Boolean(entry.archivedAt) || !LIVE.has(entry.status ?? "");
  } catch {
    return false;
  }
}

// What telemetry attributes a slice's spend to. A story that lives in an initiative keeps that initiative's slug and its own id,
// so spend from before the factory adopted it adds up; any other story is the mission and the slice.
export function sliceSpendKey(slice: FactorySlice): { initiative: string; story: string } {
  const file = slice.state.story;
  const slug = file ? /[\\/]\.harness[\\/]initiatives[\\/]([^\\/]+)[\\/]/.exec(file)?.[1] : undefined;
  const id = slug && existsSync(file!) ? frontmatter(readText(file!)).id : undefined;
  return slug && id ? { initiative: slug, story: id } : { initiative: slice.mission, story: slice.id };
}

// Starts a seat's agent: through the host in the slice's workspace when it has one, else by `agents.create` in its worktree.
export async function startSeat(
  slice: FactorySlice,
  ports: TickPaseo,
  spec: { config: Parameters<TickPaseo["agents"]["create"]>[0]["config"]; prompt: string; title: string; labels: Record<string, string> },
): Promise<{ id: string }> {
  const { workspace, worktree } = slice.state;
  // A mission that pins its models (quickpress-rea) never starts a seat on anything else: refuse and log instead.
  guardMissionSeat(slice.mission, spec.config, `${spec.labels.seat ?? "seat"} on slice ${slice.id}`);
  if (workspace && ports.host) {
    try {
      return await ports.host.startStepAgent(workspace, spec);
    } catch (error) {
      if (!worktree) throw error;
      // The host may have made the agent before it failed: a running agent with this seat's labels is that one, not a reason
      // to start a second in the same worktree.
      const made = await ports.agents
        .list?.({ filter: { includeArchived: false }, page: { limit: 200 } })
        .then(({ entries }) =>
          (entries as { agent: ListedAgent }[]).find(
            ({ agent }) =>
              !agent.archivedAt &&
              (agent.status === "running" || agent.status === "initializing") &&
              Object.entries(spec.labels).every(([key, value]) => agent.labels?.[key] === value),
          ),
        )
        .catch(() => undefined);
      if (made) return { id: made.agent.id };
      return ports.agents.create({ cwd: worktree, env: {}, ...spec });
    }
  }
  return ports.agents.create({ cwd: worktree, env: {}, ...spec });
}

// The first of `ids` whose agent is running or starting, or undefined. A failed read counts as not live, so a broken lookup
// never stalls a slice.
async function liveStepAgent(ports: TickPaseo, ids: (string | undefined)[]): Promise<string | undefined> {
  for (const agentId of new Set(ids.filter((value): value is string => Boolean(value)))) {
    const session = await Promise.resolve()
      .then(() => ports.agents.ref(agentId).refresh())
      .then((read) => read?.agent)
      .catch(() => undefined);
    if (session?.status === "running" || session?.status === "initializing") return agentId;
  }
  return undefined;
}

// The daemon's agent profiles for a mission model (the tick's profile port, else the steps' config); none on a failed read.
async function missionProfiles(ports: TickPaseo): Promise<AgentProfile[]> {
  try {
    if (ports.profiles) return (await ports.profiles()).list;
    if (ports.steps) return profilesFromConfigGet(await ports.steps.api.config.get());
  } catch {
    // The mission file still names the model; the profile only adds its mode and features.
  }
  return [];
}

// A loop step's model on a mission that pins its models; null for every other mission.
export async function missionLaunchModel(
  root: string,
  mission: string,
  step: LoopStep,
  ports: TickPaseo,
): Promise<MissionModel | null> {
  if (!missionModelsApply(mission)) return null;
  return missionStepModel(root, mission, step, await missionProfiles(ports));
}

// Starts one loop step in the slice's worktree, as the slice's builder (the reviewer for Review), and records the agent. `attempt` marks a restart
// of a step whose session died: its prompt gets the refocus lines. `failing` is the checks a QA seat saw fail.
function launcher(root: string, slice: FactorySlice, ports: TickPaseo, ctx: Parameters<typeof launchStep>[0]["ctx"]) {
  const { id, mission, state } = slice;
  const steps = ports.steps!;
  const factory = readFactory(root);
  const outcome = factory.missions.find((item) => item.id === mission)?.outcome ?? "";
  const spend = sliceSpendKey(slice);
  return async (step: LoopStep, round: number, extra: { cycle?: ReturnType<typeof readCycles>[number]; cycles?: ReturnType<typeof readCycles>; attempt?: number; failing?: string } = {}) => {
    const seat = step === "review" ? "reviewer" : "builder";
    // One step agent per slice: while the slice's seat or the story's agent is still working, nothing new starts. A manager
    // that rewrites the story's step mid-review would otherwise get a second reviewer one tick later, reloading every skill.
    const live = await liveStepAgent(ports, [state.agent, state.story && existsSync(state.story) ? frontmatter(readText(state.story)).agent : undefined]);
    if (live) return { kind: "alive", slice: id, agent: live } as TickResult;
    // A seat agent the daemon still runs for this slice that the state doesn't name (a second tick's start, or one whose id
    // was lost) also holds the slice: two agents must never work one worktree.
    const orphan = await listedSeatAgent(root, slice, ports, { exclude: state.agent ? [state.agent] : [] });
    if (orphan) return { kind: "waiting", slice: id, why: `seat agent ${orphan} is still running on this slice` } as TickResult;
    // A mission that pins its models (quickpress-rea) takes the step's model from its own pipeline.json, whatever the
    // product, Orchestrator or Hearthplay defaults would pick. A model it can't resolve, or one outside its allowed set,
    // starts nothing.
    const pinned = await missionLaunchModel(root, mission, step, ports);
    if (pinned && "refused" in pinned) {
      console.warn(`orchestrator: refused to start ${mission} ${step} on slice ${id}: ${pinned.refused}`);
      return { kind: "waiting", slice: id, why: `model refused: ${pinned.refused}` } as TickResult;
    }
    // A broken preview site or browser port is the setup's problem: nothing starts and no restart is counted. The story keeps
    // the step, round and failing checks, so the launch resumes as it was once the setup answers.
    if (step !== "review") {
      const busy = e2eBusyFor(root, slice, ports.e2e);
      const setup = (await setupGate(root, slice, ports)) ?? (busy ? ({ kind: "waiting", slice: id, why: busy } as TickResult) : null);
      if (setup) {
        if (state.story && existsSync(state.story)) writeFrontmatter(state.story, { step, round, ...(extra.failing ? { failing: JSON.stringify(extra.failing) } : {}) });
        return setup;
      }
    }
    // A restart of the same step in the same round counts against the mission's restart cap.
    if (extra.attempt) {
      const stuck = await noteRespawn(root, slice, ports);
      if (stuck) return stuck;
    }
    // The head this step starts on, so a verdict written after the branch moved on is not taken for the current head.
    await noteSeatStart(root, slice, seat);
    const agent = await launchStep({
      api: steps.api,
      storyFile: state.story,
      worktree: state.worktree,
      ctx,
      step,
      round,
      labels: {
        kind: "factory-seat",
        seat,
        "factory-slice": id,
        "factory-mission": mission,
        "loop-initiative": spend.initiative,
        "loop-story": spend.story,
        "loop-step": step,
        "loop-round": String(round),
        ...(extra.cycles ? { "loop-cycles": "subagents" } : {}),
      },
      readPipeline: steps.readPipeline,
      readAgentConfig: () => steps.readAgentConfig(step, mission),
      create: (spec) =>
        startSeat(slice, ports, {
          config: pinned?.config ?? spec.config,
          prompt: [
            spec.prompt,
            ...(seat === "builder"
              ? ["Commit your work on the slice branch in the worktree before you stop, then write `build-done` in this slice's `proof.md`.", UNDO_GUARD]
              : []),
            ...(extra.attempt ? refocusLines(outcome, factory.project) : []),
            ...(seat === "builder" && extra.failing ? [DIAGNOSIS_LINE] : []),
            ...(seat === "reviewer" ? deltaReviewLines(sliceDir(root, mission, id)) : []),
            ...quickpressSeatLines(slice, seat, Boolean(missionE2e(root, mission))),
            ...shipProvenLines(readText(join(sliceDir(root, mission, id), "state.md")), seat, Boolean(missionE2e(root, mission))),
          ].join("\n"),
          title: spec.title,
          labels: spec.labels,
        }),
      cycle: extra.cycle,
      cycles: extra.cycles,
      failing: extra.failing,
      attempt: extra.attempt,
    });
    // The agent this one replaces is done with the slice; the spawn guard must not take it back.
    if (state.agent && state.agent !== agent) retireAgent(root, slice, state.agent);
    writeSliceState(root, mission, id, { seat, agent, attempt: state.attempt + (extra.attempt ? 1 : 0) });
    return { kind: "restarted", slice: id, agent } as TickResult;
  };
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

// A slice that cannot go on tells the manager once (and Sulti a copy) and leaves the runnable set (`ready: blocked`), so the next slice can run.
// The manager clears `ready` in the slice's state.md to put it back. Also the block for a seat that looks stuck at its turn end.
export async function block(
  root: string,
  slice: FactorySlice,
  ports: Pick<TickPaseo, "steer" | "report">,
  why: string,
  how = "Clear `ready` in its state.md once it is sorted out.",
  failedRound = true,
): Promise<TickResult> {
  // A block ends the round without passing: the manager clearing `ready` starts the next one, so it counts.
  if (failedRound) noteFailedRound(root, slice, "block", why);
  const line = `Slice ${slice.id} is blocked: ${why} ${how}`;
  await ports.steer?.(line, slice.mission);
  await alsoReport(ports, line, slice.mission);
  writeSliceState(root, slice.mission, slice.id, { ready: "blocked" });
  return { kind: "waiting", slice: slice.id, why };
}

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

// The round 3 nudge for a slice, as one line for the human (Sulti, else the manager). It counts as delivered only when `steer` exists and
// resolves to something other than `false` (`steerManager` returns false with no manager); a throw is not delivered.
// Its line shows the slice's spend against the story's cap when `cost` is wired; the cap is shown here, not enforced.
async function sliceNudge(slice: FactorySlice, ports: TickPaseo, reviewRound: number): Promise<void> {
  const { cost } = ports;
  const steer = toHuman(ports);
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
  // quickpress-rea scouts and product build rounds use the builder seat + `build-done`, not initiative Implement (no-commit).
  if (quickpressReaUsesBuildSeat(root, slice, storyStep)) {
    const session = state.agent ? (await ports.agents.ref(state.agent).refresh())?.agent : undefined;
    if (session?.status === "running" || session?.status === "initializing") return null;
    return finishBuildSeat(root, slice, ports, ctx, session);
  }
  if (!steps || !state.story || !existsSync(state.story)) return null;
  // A story the loop's own session still runs isn't ours yet.
  if (meta.agent && meta.agent !== state.agent && !(await confirmDead(ports.agents, meta.agent, (await ports.agents.ref(meta.agent).refresh())?.agent))) return null;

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
    return launch("implement", 1, implementStart(worktreeState, 1, true));
  }
  if (step === "implement" && marker === MARKERS.implementDone) {
    const finished = finishedCycles(meta);
    const after = afterImplement(worktreeState, finished);
    if (after.kind === "blocked") return block(root, slice, ports, after.reason);
    const cycle = typeof finished !== "number" ? null : readCycles(worktreeState).find((item) => item.number === finished);
    await (ports.commit ?? commitStory)(state.worktree, commitSubject(worktreeState, cycle?.name ?? ctx.title));
    if (after.kind === "cycle") return launch("implement", round, { cycle: after.cycle });
    // The build gate before QA: a failure relaunches Implement with the list, counted as a restart in this round.
    const gate = await (ports.buildGate ?? buildGateProblems)(root, slice);
    if (gate.length) {
      writeFileSync(join(sliceDir(root, mission, id), FIX_LIST), `${gateList(gate)}\n`, "utf8");
      return launch("implement", round, { failing: gateList(gate), attempt: state.attempt + 1 });
    }
    // The seat that worked build is done; the QA seat gets a fresh agent.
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
  const hasPlanSection =
    readSection(worktreeState, "Plan").trim().length > 0 ||
    (sharedText ? readSection(sharedText, "Plan").trim().length > 0 : false);

  const quickpressAuto =
    mission === QUICKPRESS_REA_MISSION &&
    planAgent &&
    ports.send &&
    (marker === MARKERS.planDone || hasPlanSection);

  if (quickpressAuto && !autoApprovedPlan) {
    if (meta.status !== "awaiting-approval" && meta.status !== "planning") {
      writeFrontmatter(state.story, { status: "awaiting-approval" });
    }
    await ports.send!(planAgent, APPROVE_MESSAGE);
    writeSliceState(root, mission, id, { approve: null, auto_approved: "plan" });
    writeFrontmatter(state.story, { status: "planning", auto_approved: "plan" });
    return { kind: "alive", slice: id, agent: planAgent };
  }

  const approvedOnce = autoApprovedPlan || planApprovedOnce;
  if (approvedOnce && marker !== MARKERS.planDone && meta.status === "awaiting-approval") {
    writeSliceState(root, mission, id, { hold: PLAN_MARKER_HOLD });
    await toHuman(ports)?.(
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
      await alsoReport(ports, line, mission);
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
  writeSliceState(root, mission, id, { phase: "build", seat: null, agent: null, idle_since: null, build_nudged: false });
  if (state.story && existsSync(state.story)) writeFrontmatter(state.story, { step: "rea-scout", status: "rea-scouting", agent: null, failing: JSON.stringify(list) });
  // The last QA verdict belongs to the round that just failed: left in place, the next Test phase would read it at once.
  if (state.worktree && existsSync(state.worktree)) {
    const old = sliceVerdictState(root, slice, [TEST_DONE, TEST_FAILED]);
    if (old.marker === TEST_DONE || old.marker === TEST_FAILED) {
      writeFileSync(old.file, writeMarker(old.text, MARKERS.implementDone), "utf8");
    }
  }
  writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { qa_verdict_head: null, verdict: null });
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
    const packProblems = scout ? reaScoutPackProblems(root, slice) : [];
    // Only a pack that otherwise passes is worth the two guard runs.
    if (scout && !packProblems.length) {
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
  let failing = statusSection(worktreeState).split("\n").map((line) => line.trim()).filter(Boolean).slice(1).join("\n");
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
    writeFrontmatter(state.story, { step: "implement", round, failing: JSON.stringify(detail) });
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
  // With `evidence_check: on`, a Review about to start again on a head that already passed review is skipped: the slice
  // goes on as after that clean review.
  const passed = async () => ((await reviewPassedThisHead(root, slice)) ? cleanReview(root, slice, ports) : null);
  // Test's QA seat cleared the agent: the story's step is still the builder's, so Review starts fresh.
  if (meta.step !== "review") return (await passed()) ?? launch("review", round);

  const session = state.agent ? (await ports.agents.ref(state.agent).refresh())?.agent : undefined;
  if (session?.status === "running" || session?.status === "initializing") return null;
  // A follow-up slice's Review step writes the shared `.harness/state.md`, not the slice's own file: read whichever holds this
  // reviewer's verdict, or a clean review would never be seen and the slice would sit in review.
  const { text: worktreeState, marker } = sliceVerdictState(root, slice, [MARKERS.reviewDone, MARKERS.reviewFailed]);
  if (marker !== MARKERS.reviewDone && marker !== MARKERS.reviewFailed) {
    const gone = await confirmDead(ports.agents, state.agent, session);
    const ended = gone || session?.status === "idle" || session?.attentionReason === "finished";
    return ended ? ((await passed()) ?? launch("review", round, { attempt: state.attempt + 1 })) : null;
  }
  // A review of a head the branch has moved past is not a review of the current one: Review runs again on the current head.
  // Not a restart of a dead step, so no restart is counted.
  const moved = await staleVerdictHead(root, slice);
  if (moved) {
    retireAgent(root, slice, state.agent);
    const relaunched = await launcher(root, { ...slice, state: { ...state, agent: "" } }, ports, ctx)("review", round);
    return relaunched.kind === "restarted"
      ? relaunched
      : { kind: "waiting", slice: id, why: `the review covers ${short(moved.seen)}, but the branch head is ${short(moved.now)}` };
  }
  const maxRounds = repoPipelineConfig(pipelineSettings.schema.parse({}), state.worktree).reviewRounds;
  const reviewRound = reviewRoundOf(meta);
  const after = afterReview(worktreeState, marker, reviewRound, maxRounds);
  if (after.kind === "blocked") return block(root, slice, ports, after.reason);
  if (after.kind === "fix") {
    // Review round 2 has ended and round 3 is about to start: tell the manager before it spends anything.
    if (reviewRound + 1 === ROUND_NUDGE_AT) await sliceNudge(slice, ports, reviewRound + 1);
    writeFrontmatter(state.story, { review_round: reviewRound + 1 });
    noteFailedRound(root, slice, "review", openFindings(worktreeState));
    await noteReviewed(root, slice, openFindings(worktreeState));
    if (isReaScout(root, slice)) return scoutBackToBuild(root, slice, ports, openFindings(worktreeState));
    writeSliceState(root, mission, id, { phase: "build" });
    const stuck = await roundCapGate(root, slice, ports);
    if (stuck) {
      writeFrontmatter(state.story, { step: "implement", round: round + 1 });
      return stuck;
    }
    return launch("implement", round + 1);
  }
  // The head this clean review covers, so a Review that would start again on it is skipped (`evidence_check: on` only).
  if (evidenceCheckOn(root, mission)) {
    const head = await worktreeHead(state.worktree);
    if (head) writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), { review_done_head: head });
  }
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
      await toHuman(ports)?.(`Slice ${id} passed review: REA scout audit-done at ${head ? short(head) : "an unknown head"}. Start the product slice when ready.`, mission);
      return { kind: "advanced", slice: id, phase: "done" };
    }
    // The manager hears once: `ready` takes the slice out of the runnable set, so no later pass steers again.
    await toHuman(ports)?.(`Slice ${id} passed review and is ready for you. Nothing was pushed and no PR was opened.`, mission);
    // The reviewer is done: the slice no longer has a seat at work, so nothing reads it as mid-review.
    retireAgent(root, slice, state.agent);
    writeSliceState(root, mission, id, { ready: "review", seat: null, agent: null, idle_since: null });
    return { kind: "waiting", slice: id, why: "it is ready for the manager" };
  }
  writeSliceState(root, mission, id, { phase: "ship", seat: null, agent: null });
  return { kind: "advanced", slice: id, phase: "ship" };
}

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

  if (!state.pr) {
    const maxRounds = repoPipelineConfig(pipelineSettings.schema.parse({}), state.worktree).reviewRounds;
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
      });
      if (!pr) {
        await toHuman(ports)?.(`Slice ${id} has nothing to ship: its work is already on ${ctx.base}.`, mission);
        writeSliceState(root, mission, id, { ready: "ci" });
        return { kind: "waiting", slice: id, why: "it has nothing to ship" };
      }
      writeSliceState(root, mission, id, { pr: String(pr.number) });
      writeFrontmatter(state.story, { status: "pr-open", pr: pr.number, ci: "pending" });
      return { kind: "waiting", slice: id, why: `PR #${pr.number} is open` };
    } catch (error) {
      return { kind: "waiting", slice: id, why: `could not open the PR: ${failureText(error)}` };
    }
  }

  const fixer = state.agent ? (await ports.agents.ref(state.agent).refresh())?.agent : undefined;
  const fixing = marker === "fix-running";
  if (fixing && (fixer?.status === "running" || fixer?.status === "initializing")) return null;
  const cwd = state.worktree;
  if (marker === MARKERS.fixDone) {
    try {
      await (ports.push ?? pushStoryFix)(cwd, commitSubject(worktreeState, "Fix failing CI checks"));
    } catch (error) {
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
      await toHuman(ports)?.(`Slice ${id}: ${why}. PR ${pr.url} needs you.`, mission);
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
      await toHuman(ports)?.(`Slice ${id}: ${action.reason}. PR ${pr.url} needs you.`, mission);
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
        await toHuman(ports)?.(`Slice ${id} is ready for you: PR ${pr.url} is open, CI is green and the full browser suite passed locally (${suite.why}). It is not merged.`, mission);
        writeSliceState(root, mission, id, { ready: "ci" });
      }
      return { kind: "waiting", slice: id, why: "CI and the full suite are green and the PR awaits a merge" };
    }
    if (state.ready !== "ci") {
      await toHuman(ports)?.(`Slice ${id} is ready for you: PR ${pr.url} is open and CI is green. It is not merged.`, mission);
      writeSliceState(root, mission, id, { ready: "ci" });
    }
    return { kind: "waiting", slice: id, why: "CI is green and the PR awaits a merge" };
  }
  return { kind: "waiting", slice: id, why: `CI is ${action.kind === "wait" ? action.ci : "unknown"}` };
}
