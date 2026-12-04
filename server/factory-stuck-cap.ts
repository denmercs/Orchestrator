import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { readMarker, statusSection } from "../shared/story-method";
import { factoryDir, sliceDir, writeSliceState } from "./factory-layout";
import { alsoReport } from "./factory-report";
import type { TickPaseo, TickResult } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";

// The round cap and stuck hold. Opt-in per mission: a mission.md with `round_cap` set turns it on.
//
// `attempt` counts every seat the tick starts (builder, QA, every stall or crash restart), so it is no measure of tries.
// This counts what is: a failed round (a test-failed verdict, a review with open findings, or a block), and restarts
// of a seat within one round. Over a cap the slice stops with `hold: stuck`, writes `stuck.md` (what is proven, what is
// open, the choices), and tells the manager and the human once. The factory then runs the next runnable slice.
//
// The chain is worker (this plugin) > manager > supervisor (the Grok bot, told by the nudger) > human. The manager never
// clears the hold and writes `resolve` only when the Grok bot or the human tells it to; it may split the open list into a follow-up slice left at `run: off`. The
// supervisor may retry a `stalls` hold once (`resolved_by: supervisor`); the human may always retry (`resolve: retry`).

export const STUCK_HOLD = "stuck";
export type StuckReason = "rounds" | "stalls" | "needs-human" | "no-progress" | "human-capture";
export type StuckCaps = { rounds: number; respawns: number; scoutReviews: number };

const DEFAULT_RESPAWN_CAP = 2;
const DEFAULT_SCOUT_REVIEW_CAP = 2;
const PROVEN_LINES = 8;

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const stateFile = (root: string, slice: FactorySlice) => join(sliceDir(root, slice.mission, slice.id), "state.md");
const fieldsOf = (root: string, slice: FactorySlice) => frontmatter(readText(stateFile(root, slice)));
const count = (value: string | undefined) => Number(value) || 0;

function cap(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

// The mission's caps, or null when the mission has no `round_cap` (or `round_cap: off`).
export function missionStuckCaps(root: string, mission: string): StuckCaps | null {
  const meta = frontmatter(readText(join(factoryDir(root), "missions", mission, "mission.md")));
  const rounds = Number(meta.round_cap);
  if (!Number.isInteger(rounds) || rounds < 1) return null;
  return {
    rounds,
    respawns: cap(meta.respawn_cap, DEFAULT_RESPAWN_CAP),
    scoutReviews: cap(meta.scout_review_cap, DEFAULT_SCOUT_REVIEW_CAP),
  };
}

// A failure's fingerprint, so two rounds that failed the same way can be told apart from two that failed differently.
// Lines are trimmed, lowercased, stripped of checkboxes, bullets and run-specific ids (evidence `ev_`/`unk_` ids, commit
// hashes), de-duplicated and sorted. Empty when there is nothing to compare.
export function failureSignature(text: string): string {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) =>
      line
        .trim()
        .toLowerCase()
        .replace(/^[-*]\s*(\[[ x]\]\s*)?/, "")
        .replace(/\b(ev|unk)_[0-9a-f]+\b/g, "")
        .replace(/\b[0-9a-f]{7,40}\b/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean);
  if (!lines.length) return "";
  return createHash("sha1").update([...new Set(lines)].sort().join("\n")).digest("hex").slice(0, 16);
}

// The open (unchecked) items under `## Review findings` in a worktree's `.harness/state.md`, one per line.
export function openFindings(worktreeState: string): string {
  const text = worktreeState.replace(/\r\n/g, "\n");
  const findings = /## Review findings\n([\s\S]*?)(\n## |$)/.exec(text)?.[1] ?? "";
  return findings.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("- [ ]")).join("\n");
}

// A round ended without passing: a failed test, a review with open findings, or a block. The restart count starts over.
// `failure` is what failed (the failing checks, the open findings, the block reason): the same failure as the round before
// marks the slice `no_progress`, and the gate stops it before another round.
export function noteFailedRound(root: string, slice: FactorySlice, kind: "test" | "review" | "block", failure = ""): void {
  if (!missionStuckCaps(root, slice.mission)) return;
  const fields = fieldsOf(root, slice);
  const sig = failureSignature(failure);
  const patch: Record<string, string | null> = {
    failed_rounds: String(count(fields.failed_rounds) + 1),
    respawns: null,
    respawn_key: null,
    fail_sig: sig || null,
    no_progress: sig && sig === fields.fail_sig ? "on" : null,
  };
  if (kind === "review" && slice.state.kind === "scout") patch.scout_review_fails = String(count(fields.scout_review_fails) + 1);
  writeFrontmatter(stateFile(root, slice), patch);
}

// A slice flagged `capture: human` (behavior only a person can perform, like real key presses or hover) is held for the
// human before any agent round runs, instead of after agents fail at it. The human's `resolve: retry` marks it
// `capture: done` and agent rounds go on from the captured evidence. Null when the slice isn't flagged.
export async function humanCaptureGate(root: string, slice: FactorySlice, ports: Pick<TickPaseo, "steer" | "report">): Promise<TickResult | null> {
  if (fieldsOf(root, slice).capture !== "human") return null;
  return applyStuck(root, slice, ports, "human-capture", "its spec flags behavior only a person can perform (`capture: human`), so no agent round runs until it is captured.", new Date(), {
    capture_hold: "on",
  });
}

// Before the next round launches: over a cap, the slice stops instead. Null when it may go on.
export async function roundCapGate(root: string, slice: FactorySlice, ports: Pick<TickPaseo, "steer" | "report">): Promise<TickResult | null> {
  const caps = missionStuckCaps(root, slice.mission);
  if (!caps) return null;
  const fields = fieldsOf(root, slice);
  const rounds = count(fields.failed_rounds);
  const allowRounds = caps.rounds + count(fields.round_allow);
  if (slice.state.kind === "scout" && count(fields.scout_review_fails) >= caps.scoutReviews + count(fields.scout_review_allow)) {
    return applyStuck(root, slice, ports, "needs-human", `${count(fields.scout_review_fails)} failed reviews of the evidence pack`);
  }
  if (fields.no_progress === "on") return applyStuck(root, slice, ports, "no-progress", `round ${rounds} failed the same way as the round before.`);
  if (rounds >= allowRounds) return applyStuck(root, slice, ports, "rounds", `${rounds} failed rounds (cap ${allowRounds})`);
  return null;
}

// A seat is about to be restarted in the same round (it stalled, crashed or ended its turn with no progress). Over the
// restart cap the slice stops instead: restarting again rarely fixes what stopped it. Null when the restart may go ahead.
export async function noteRespawn(root: string, slice: FactorySlice, ports: Pick<TickPaseo, "steer" | "report">): Promise<TickResult | null> {
  const caps = missionStuckCaps(root, slice.mission);
  if (!caps) return null;
  const fields = fieldsOf(root, slice);
  const key = `${slice.state.phase}:${count(fields.failed_rounds)}`;
  const respawns = fields.respawn_key === key ? count(fields.respawns) : 0;
  if (respawns >= caps.respawns) {
    const last = slice.state.stall ? ` Last: ${slice.state.stall}.` : "";
    return applyStuck(root, slice, ports, "stalls", `${respawns} seat restarts in the ${slice.state.phase} phase without progress.${last}`);
  }
  writeFrontmatter(stateFile(root, slice), { respawns: String(respawns + 1), respawn_key: key });
  return null;
}

// How many retries the supervisor (the Grok bot between the manager and the human) may grant one slice.
export const SUPERVISOR_RETRIES = 1;

// The first check of every pass. A held slice waits, even at `run: on`; `resolve: retry` releases it with one more round
// and a fresh restart count. The human may always retry. The supervisor (`resolved_by: supervisor`) may retry only a
// `stalls` hold, once per slice: anything else is refused, switched back off and marked `escalated: refused` so the
// human hears it. Null when the slice isn't held (or was just released).
export async function stuckHoldGate(root: string, slice: FactorySlice, ports: Pick<TickPaseo, "steer" | "report"> = {}): Promise<TickResult | null> {
  const fields = fieldsOf(root, slice);
  if (fields.hold !== STUCK_HOLD) return null;
  if (fields.resolve !== "retry") return { kind: "waiting", slice: slice.id, why: `it is held as stuck (${fields.stuck_reason || "see stuck.md"})` };
  const bySupervisor = fields.resolved_by === "supervisor";
  const supervisorRetries = count(fields.supervisor_retries);
  if (bySupervisor && (fields.stuck_reason !== "stalls" || supervisorRetries >= SUPERVISOR_RETRIES)) {
    writeSliceState(root, slice.mission, slice.id, { run: false });
    writeFrontmatter(stateFile(root, slice), { resolve: null, resolved_by: null, escalated: "refused" });
    const why = fields.stuck_reason !== "stalls" ? `a ${fields.stuck_reason || "stuck"} hold needs the human` : "it already used its one supervisor retry";
    await alsoReport(ports, `Slice ${slice.id}: the supervisor's retry was refused (${why}). It stays held; see stuck.md. Only the human can retry it now.`, slice.mission);
    return { kind: "waiting", slice: slice.id, why: `the supervisor's retry was refused (${why})` };
  }
  const caps = missionStuckCaps(root, slice.mission);
  const patch: Record<string, string | null> = {
    hold: null,
    resolve: null,
    resolved_by: null,
    stuck_reason: null,
    stuck_at: null,
    escalated: null,
    respawns: null,
    respawn_key: null,
    no_progress: null,
    ...(bySupervisor ? { supervisor_retries: String(supervisorRetries + 1) } : {}),
    // Released after the human captured it: agent rounds go on from that evidence.
    ...(fields.capture_hold === "on" ? { capture: "done", capture_hold: null } : {}),
  };
  if (caps) {
    // One more of whichever cap stopped it, counted from where the slice is now.
    patch.round_allow = String(Math.max(0, count(fields.failed_rounds) + 1 - caps.rounds));
    patch.scout_review_allow = String(Math.max(0, count(fields.scout_review_fails) + 1 - caps.scoutReviews));
  }
  writeFrontmatter(stateFile(root, slice), patch);
  return null;
}

const ADVICE: Record<StuckReason, string> = {
  stalls:
    "The seat keeps stopping without progress. That is usually the setup, not the code: check the preview site, the browser debugging port, a waiting permission prompt, or a seat running the wrong steps. Fix that, then retry.",
  "needs-human":
    "Agents could not produce evidence the reviewer accepts. Capture the behavior by hand (a person performs it while the capture runs), save it in the evidence folder, then retry so review runs on it.",
  "no-progress":
    "This round failed exactly the way the last one did, so another agent round would most likely repeat it. Read the open list: if the fix is clear, retry once with that direction; if the spec asks for something agents can't do, split or park it.",
  "human-capture":
    "This behavior needs a person to perform it, so no agent round was spent. Perform it while the capture runs, save the evidence in the slice's evidence folder, then write `resolve: retry` and `run: on`. Agent rounds then go on from your capture.",
  rounds:
    "Three rounds did not get it over the line. Stage what is proven, split the open list into a follow-up slice (left at `run: off`), and decide whether that follow-up is worth running.",
};

function proofHighlights(proof: string): string[] {
  const lines = proof.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("- ") && !/^- (build|test)-done$/.test(line));
  return lines.slice(-PROVEN_LINES).map((line) => (line.length > 240 ? `${line.slice(0, 237)}...` : line));
}

function openItems(slice: FactorySlice): string[] {
  const worktreeState = slice.state.worktree ? readText(join(slice.state.worktree, ".harness", "state.md")) : "";
  const findings = /## Review findings\n([\s\S]*?)(\n## |$)/.exec(worktreeState)?.[1] ?? "";
  const open = findings.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("- [ ]"));
  const status = statusSection(worktreeState).split("\n").map((line) => line.trim()).filter(Boolean);
  const qa = readMarker(worktreeState).marker === "test-failed" ? status.slice(1).map((line) => `- QA: ${line}`) : [];
  return [...open, ...qa];
}

export function stuckReport(slice: FactorySlice, fields: Record<string, string>, reason: StuckReason, detail: string, now: Date): string {
  const proven = proofHighlights(slice.proof);
  const open = openItems(slice);
  return [
    `# Stuck: ${slice.id}`,
    "",
    `- When: ${now.toISOString()}`,
    `- Reason: ${reason}: ${detail}`,
    `- Phase: ${slice.state.phase}, failed rounds ${count(fields.failed_rounds)}, restarts this round ${count(fields.respawns)}, seats started ${slice.state.attempt}`,
    ...(slice.state.stall ? [`- Last stall: ${slice.state.stall}`] : []),
    "",
    "## Recommended",
    "",
    ADVICE[reason],
    "",
    "## Proven so far (latest proof.md lines)",
    "",
    ...(proven.length ? proven : ["- (nothing recorded in proof.md)"]),
    "",
    "## Still open",
    "",
    ...(open.length ? open : ["- (no open review findings or QA failures recorded; see proof.md and logs/)"]),
    "",
    "## Choices",
    "",
    "The supervisor (Grok bot) reads this first. For a `stalls` hold it may get the setup fixed and have the manager retry once (`resolve: retry`, `resolved_by: supervisor`, `run: on`). Everything else goes to the human, who picks:",
    "",
    "- **Retry:** fix what stopped it, then write `resolve: retry` and `run: on` in this slice's state.md. It gets one more round.",
    "- **Split:** the manager stages the proven work and writes the open list as a follow-up slice at `run: off`. This slice stays held.",
    "- **Human capture:** record the evidence by hand, then retry.",
    "- **Park:** do nothing. The factory has already moved on to the next slice.",
    "",
  ].join("\n");
}

// Stops the slice: `run: off`, `hold: stuck`, the seat cleared, `stuck.md` written, one line to the manager and the human.
export async function applyStuck(
  root: string,
  slice: FactorySlice,
  ports: Pick<TickPaseo, "steer" | "report">,
  reason: StuckReason,
  detail: string,
  now = new Date(),
  extra: Record<string, string | null> = {},
): Promise<TickResult> {
  writeSliceState(root, slice.mission, slice.id, { run: false, agent: null, seat: null, idle_since: null });
  writeFrontmatter(stateFile(root, slice), { hold: STUCK_HOLD, stuck_reason: reason, stuck_at: now.toISOString(), resolve: null, resolved_by: null, escalated: null, ...extra });
  const fields = fieldsOf(root, slice);
  writeFileSync(join(sliceDir(root, slice.mission, slice.id), "stuck.md"), stuckReport(slice, fields, reason, detail, now), "utf8");
  const line = `Slice ${slice.id} is stuck (${reason}): ${detail} It is held at run: off; see stuck.md in its folder. Do not clear the hold or retry it; move on to the next slice. The supervisor reviews it and the human decides.`;
  await Promise.resolve().then(() => ports.steer?.(line, slice.mission)).catch(() => undefined);
  await alsoReport(ports, line, slice.mission).catch(() => undefined);
  return { kind: "waiting", slice: slice.id, why: `it is stuck (${reason})` };
}
