import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FactorySlice } from "../shared/factory";
import type { ReviewMode } from "../shared/pipeline";
import { MARKERS, readMarker } from "../shared/story-method";
import { evidenceCheckOn } from "./factory-evidence";
import { factoryDir, sliceDir } from "./factory-layout";
import { sliceHarnessStateFile } from "./factory-slice-harness";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { missionModelsApply, QUICKPRESS_REA_MISSION } from "./mission-models";
import type { TickPaseo } from "./factory-tick";

const execFileAsync = promisify(execFile);

export async function headSha(cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd, timeout: 60_000, maxBuffer: 1024 * 1024 });
  return stdout.trim();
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

export const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

export function sliceHarnessPath(root: string, slice: FactorySlice): string {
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

export const sliceFields = (root: string, slice: FactorySlice) => frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md")));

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

export type ListedAgent = { id: string; status?: string; archivedAt?: string | null; labels?: Record<string, string> };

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

export const short = (sha: string) => sha.slice(0, 8);

// Same-head skips (`evidence_check: on` only): QA's test-done recorded for the branch head now (`verdict` and
// `qa_verdict_head` in the slice state, written when Test passed).
export async function qaPassedThisHead(root: string, slice: FactorySlice): Promise<boolean> {
  if (!evidenceCheckOn(root, slice.mission)) return false;
  return qaVerifiedHead(root, slice);
}

// Whether QA already recorded `test-done` on the current branch head (independent of `evidence_check`).
export async function qaVerifiedHead(root: string, slice: FactorySlice): Promise<boolean> {
  const fields = sliceFields(root, slice);
  const recorded = (fields.qa_verdict_head ?? "").trim();
  if ((fields.verdict ?? "").trim() !== TEST_DONE || !recorded) return false;
  return recorded === (await worktreeHead(slice.state.worktree));
}

// Mission-level `review_mode` override (`light` or `full`), or undefined when unset.
export function missionReviewMode(root: string, mission: string): ReviewMode | undefined {
  const raw = (frontmatter(readText(join(factoryDir(root), "missions", mission, "mission.md"))).review_mode ?? "").trim().toLowerCase();
  if (raw === "light" || raw === "full") return raw;
  return undefined;
}

// Whether Plan auto-approves once a plan section or `plan-done` exists (`auto_approve_plan` in mission.md).
// Defaults to true for QuickPress missions (`quickpress-rea`, `wiscodes-quickpress`) and false otherwise.
export function missionAutoApprovePlan(root: string, mission: string): boolean {
  const raw = (frontmatter(readText(join(factoryDir(root), "missions", mission, "mission.md"))).auto_approve_plan ?? "").trim().toLowerCase();
  if (raw === "on" || raw === "true" || raw === "1") return true;
  if (raw === "off" || raw === "false" || raw === "0") return false;
  return missionModelsApply(mission);
}

// Whether round-1 Implement runs all open cycles via subagents in one parent session (`subagent_cycles` in mission.md).
// Defaults to false for QuickPress missions (one fresh agent per cycle) and true for all other missions.
export function missionSubagentCycles(root: string, mission: string): boolean {
  const raw = (frontmatter(readText(join(factoryDir(root), "missions", mission, "mission.md"))).subagent_cycles ?? "").trim().toLowerCase();
  if (raw === "on" || raw === "true" || raw === "1") return true;
  if (raw === "off" || raw === "false" || raw === "0") return false;
  return !missionModelsApply(mission);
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
