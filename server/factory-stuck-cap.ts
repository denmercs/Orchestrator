import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { readMarker, statusSection } from "../shared/story-method";
import { factoryDir, sliceDir, writeSliceState } from "./factory-layout";
import type { TickPaseo, TickResult } from "./factory-tick";
import { worktreeHead } from "./factory-seat-state";
import { sliceHarness } from "./factory-slice-harness";
import { frontmatter, writeFrontmatter } from "./harness-layout";

// The round cap and stuck hold. On by default with sensible caps (round_cap: 3, respawn_cap: 2, scout_review_cap: 2);
// set `round_cap: off` (or `0` / `false`) in mission.md to disable, or override individual cap keys.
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
export type StuckReason = "rounds" | "stalls" | "needs-human" | "no-progress" | "human-capture" | "fails-on-base" | "setup";
export type StuckCaps = { rounds: number; respawns: number; scoutReviews: number };

const DEFAULT_ROUND_CAP = 3;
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

// The mission's caps (on by default), or null only when `round_cap` is explicitly disabled (`off`, `0`, `false`).
export function missionStuckCaps(root: string, mission: string): StuckCaps | null {
  const meta = frontmatter(readText(join(factoryDir(root), "missions", mission, "mission.md")));
  const rawRound = (meta.round_cap ?? "").trim().toLowerCase();
  if (rawRound === "off" || rawRound === "0" || rawRound === "false") return null;
  return {
    rounds: cap(meta.round_cap, DEFAULT_ROUND_CAP),
    respawns: cap(meta.respawn_cap, DEFAULT_RESPAWN_CAP),
    scoutReviews: cap(meta.scout_review_cap, DEFAULT_SCOUT_REVIEW_CAP),
  };
}

// A failure's fingerprint, so two rounds that failed the same way can be told apart from two that failed differently.
// Lines are trimmed, lowercased, stripped of checkboxes, bullets and run-specific ids (evidence `ev_`/`unk_` ids, commit
// hashes), de-duplicated and sorted. Empty when there is nothing to compare.
export function failureSignature(text: string): string {
  const lines = failureLines(text);
  if (!lines.length) return "";
  return createHash("sha1").update(lines.join("\n")).digest("hex").slice(0, 16);
}

// A failure's lines, normalized as for the fingerprint: de-duplicated and sorted.
export function failureLines(text: string): string[] {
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
  return [...new Set(lines)].sort();
}

// How alike two failures read, 0 to 1: the shared share of their words (3+ letters or digits). A reviewer rewording the
// same problem scores high; a different problem scores low.
const FILLER = new Set(["the", "and", "for", "with", "does", "doesn", "not", "still", "also", "now", "are", "was", "were", "has", "have", "this", "that", "its", "but", "isn", "don", "can", "cannot", "should", "any", "yet", "again"]);

export function failureSimilarity(a: string[], b: string[]): number {
  const words = (lines: string[]) => new Set(lines.join(" ").split(/[^a-z0-9]+/).filter((word) => word.length >= 3 && !FILLER.has(word)));
  const left = words(a);
  const right = words(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

// At or above this similarity two failures count as the same problem.
export const SAME_FAILURE = 0.6;

// No progress: this round's failure is the last round's again (same fingerprint, or reworded: similar enough), and it is
// not smaller. A round with fewer failing items made progress, however alike the rest reads, so it is never cut short.
export function sameFailure(previous: string[], current: string[]): boolean {
  if (!previous.length || !current.length) return false;
  if (current.length < previous.length) return false;
  if (previous.join("\n") === current.join("\n")) return true;
  return failureSimilarity(previous, current) >= SAME_FAILURE;
}

// The checks a failure names: test files (`e2e/x.spec.ts`) and test titles picked with `-g "…"`. Sorted, de-duplicated.
export function failingChecks(lines: string[]): string[] {
  const keys = new Set<string>();
  for (const line of lines) {
    for (const match of line.matchAll(/[\w./\\-]+\.(?:spec|test)\.[cm]?[jt]sx?/gi)) keys.add(match[0].toLowerCase().replace(/\\/g, "/"));
    for (const match of line.matchAll(/-g\s+["“']([^"”']+)["”']/gi)) keys.add(`-g ${match[1].toLowerCase()}`);
  }
  return [...keys].sort();
}

// The same checks failing as the round before, with no fewer failing items: a different error message on the same test
// is still the same test failing.
export function sameChecks(previous: string[], current: string[]): boolean {
  if (!previous.length || current.length < previous.length) return false;
  const before = failingChecks(previous);
  const now = failingChecks(current);
  return before.length > 0 && before.join("\n") === now.join("\n");
}

const DIAGNOSIS = /^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?diagnosis(?:\*\*)?:(.*)$/gim;
const CITED_FILE = /[\w.\\/-]+\.[A-Za-z0-9]{1,6}\b/g;

// `Diagnosis:` lines in proof.md (the builder's named cause, citing the evidence). With `exists`, a line counts only when
// a file it cites (`logs/test-3.log`, `error-context.md`) exists, so a line with no evidence can't reset the blind-retry check.
export function diagnosisCount(proof: string, exists?: (ref: string) => boolean): number {
  let total = 0;
  for (const match of proof.matchAll(DIAGNOSIS)) {
    if (!exists || (match[1]?.match(CITED_FILE) ?? []).some((ref) => exists(ref))) total += 1;
  }
  return total;
}

// A file a slice's proof cites: under the slice folder or the worktree.
export function sliceFileExists(root: string, slice: FactorySlice): (ref: string) => boolean {
  const dirs = [sliceDir(root, slice.mission, slice.id), slice.state.worktree].filter(Boolean);
  return (ref) => !isAbsolute(ref) && !ref.split(/[\\/]/).includes("..") && dirs.some((dir) => existsSync(join(dir, ref)));
}

// The open (unchecked) items under `## Review findings` in a worktree's `.harness/state.md`, one per line.
export function openFindings(worktreeState: string): string {
  const text = worktreeState.replace(/\r\n/g, "\n");
  const findings = /## Review findings\n([\s\S]*?)(\n## |$)/.exec(text)?.[1] ?? "";
  return findings.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("- [ ]")).join("\n");
}

// Whether any open finding blocks. Review tags each line `blocking` or `non-blocking`; an untagged line counts as blocking.
export function hasBlockingFinding(findings: string): boolean {
  return findings
    .split("\n")
    .map((line) => line.trim().replace(/^[-*]\s*(\[[ xX]\]\s*)?/, ""))
    .some((line) => line !== "" && !/^non-blocking\b/i.test(line));
}

// A round ended without passing: a failed test, a review with open findings, or a block. The restart count starts over.
// `failure` is what failed (the failing checks, the open findings, the block reason): the same failure as the round before
// (see `sameFailure`) marks the slice `no_progress`, and the gate stops it before another round. The last failure's
// normalized lines are kept in the slice folder as `fail-last.txt` to compare against.
export function noteFailedRound(root: string, slice: FactorySlice, kind: "test" | "review" | "block", failure = ""): void {
  if (!missionStuckCaps(root, slice.mission)) return;
  const scout = slice.state.kind === "scout" || slice.state.kind === "scout-fix";
  // A scout review whose open findings are all non-blocking did not fail: its fixes still run, but the round is not counted.
  if (kind === "review" && scout && failure.trim() !== "" && !hasBlockingFinding(failure)) return;
  const fields = fieldsOf(root, slice);
  const lastFile = join(sliceDir(root, slice.mission, slice.id), "fail-last.txt");
  const previous = failureLines(readText(lastFile));
  const current = failureLines(failure);
  // A blind retry: the same browser or test check failed again and the round wrote no new `Diagnosis:` line citing a file
  // that exists (the saved error context, trace or log).
  const diagnoses = diagnosisCount(readText(join(sliceDir(root, slice.mission, slice.id), "proof.md")), sliceFileExists(root, slice));
  const blindRetry = kind === "test" && sameChecks(previous, current) && diagnoses <= count(fields.diag_seen);
  const patch: Record<string, string | null> = {
    failed_rounds: String(count(fields.failed_rounds) + 1),
    respawns: null,
    respawn_key: null,
    fail_sig: failureSignature(failure) || null,
    no_progress: sameFailure(previous, current) || blindRetry ? "on" : null,
    diag_seen: String(diagnoses),
  };
  if (kind === "review" && scout)
    patch.scout_review_fails = String(count(fields.scout_review_fails) + 1);
  writeFrontmatter(stateFile(root, slice), patch);
  writeFileSync(lastFile, current.join("\n"), "utf8");
}

// Behavior agents can't perform in a browser they drive: hover, real key presses and shortcuts, drag and drop, right-click.
export const HUMAN_ONLY = /\b(hover(s|ing|ed)?|mouse ?over|key ?press(es)?|keystrokes?|keyboard shortcuts?|shortcuts?|key chords?|chords?|ctrl\s*\+|cmd\s*\+|drag(ging|ged)?( and |-|\s)?drop|drag(ging)?|right[- ]click(s|ing)?|trusted (key|input) events?)\b/i;

// What makes a slice human-only, or null: `capture: human` set by hand, or (in a capped mission) a scout whose spec
// describes behavior in `HUMAN_ONLY`. `capture: agent` overrides the spec match; `capture: done` means it was captured.
export function humanOnlyReason(root: string, slice: FactorySlice): string | null {
  const capture = fieldsOf(root, slice).capture;
  if (capture === "human") return "its spec flags behavior only a person can perform (`capture: human`)";
  if (capture || (slice.state.kind !== "scout" && slice.state.kind !== "scout-fix") || !missionStuckCaps(root, slice.mission))
    return null;
  const match = HUMAN_ONLY.exec(slice.spec);
  return match ? `its spec describes behavior only a person can perform ("${match[0]}"; write \`capture: agent\` if agents can do it)` : null;
}

// A human-only slice is held for the human before any agent round runs, instead of after agents fail at it. The human's
// `resolve: retry` marks it `capture: done` and agent rounds go on from the captured evidence. Null when it isn't.
export async function humanCaptureGate(root: string, slice: FactorySlice, ports: Pick<TickPaseo, "steer">): Promise<TickResult | null> {
  const why = humanOnlyReason(root, slice);
  if (!why) return null;
  return applyStuck(root, slice, ports, "human-capture", `${why}, so no agent round runs until it is captured.`, new Date(), { capture_hold: "on" });
}

// QA ran each failing check on the base branch too (`base: fail` / `base: pass` at the end of its line). When every one
// fails on base as well, the story's code is not the cause: the slice is held for the environment and no round is spent.
const CHECK_LINE = /^(?:[-*]\s|`|(?:npm|npx|pnpm|yarn|bun|node|tsc|vitest|playwright|biome)\b|\S+\/\S|\S+\.\w+(?:\s|$))|\bbase:\s*(?:fail|pass)\b/i;

// The check lines of a test-failed `## Status`: skips the marker line, blank lines and prose before the first check, and
// stops at the first prose line after the checks have started (a commit subject must not pass for a check).
export function checkLines(status: string): string {
  const out: string[] = [];
  for (const line of status.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(1)) {
    if (CHECK_LINE.test(line)) out.push(line);
    else if (out.length) break;
  }
  return out.join("\n");
}

export function failsOnBase(failing: string): boolean {
  const lines = failing.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((line) => /\bbase:\s*fail\b/i.test(line));
}

export async function failsOnBaseGate(
  root: string,
  slice: FactorySlice,
  ports: Pick<TickPaseo, "steer">,
  failing: string,
): Promise<TickResult | null> {
  if (!missionStuckCaps(root, slice.mission) || !failsOnBase(failing)) return null;
  return applyStuck(root, slice, ports, "fails-on-base", `every failing check also fails on the base branch:\n${failing.trim()}`);
}

// Before the next round launches: over a cap, the slice stops instead. Null when it may go on.
export async function roundCapGate(root: string, slice: FactorySlice, ports: Pick<TickPaseo, "steer">): Promise<TickResult | null> {
  const caps = missionStuckCaps(root, slice.mission);
  if (!caps) return null;
  const fields = fieldsOf(root, slice);
  const rounds = count(fields.failed_rounds);
  const allowRounds = caps.rounds + count(fields.round_allow);
  if (
    (slice.state.kind === "scout" || slice.state.kind === "scout-fix") &&
    count(fields.scout_review_fails) >= caps.scoutReviews + count(fields.scout_review_allow)
  ) {
    return applyStuck(root, slice, ports, "needs-human", `${count(fields.scout_review_fails)} failed reviews of the evidence pack`);
  }
  if (fields.no_progress === "on") return applyStuck(root, slice, ports, "no-progress", `round ${rounds} failed the same way as the round before.`);
  if (rounds >= allowRounds) return applyStuck(root, slice, ports, "rounds", `${rounds} failed rounds (cap ${allowRounds})`);
  return null;
}

// A seat is about to be restarted in the same round (it stalled, crashed or ended its turn with no progress). Over the
// restart cap the slice stops instead: restarting again rarely fixes what stopped it. Null when the restart may go ahead.
export async function noteRespawn(root: string, slice: FactorySlice, ports: Pick<TickPaseo, "steer">): Promise<TickResult | null> {
  const caps = missionStuckCaps(root, slice.mission);
  if (!caps) return null;
  const fields = fieldsOf(root, slice);
  const key = `${slice.state.phase}:${count(fields.failed_rounds)}`;
  // A commit since the recorded head, pushed or not, is progress: the restart count starts over from it.
  const head = await worktreeHead(slice.state.worktree);
  if (head && fields.head && head !== fields.head) {
    writeFrontmatter(stateFile(root, slice), { head, respawns: "0", respawn_key: key });
    return null;
  }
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
// and a fresh restart count. The human may always retry. The supervisor (`resolved_by: supervisor`) may retry once per
// slice for `stalls`, `rounds`, or `no-progress` (targeted fix before auto-split); other holds are refused, switched
// back off and marked `escalated: refused` so the human hears it. Null when the slice isn't held (or was just released).
// Why a held or escalated slice must not start another factory seat (Test, Review, builder).
export function factorySeatBlocked(root: string, slice: FactorySlice): string | null {
  const fields = fieldsOf(root, slice);
  if (fields.escalated === "human") return "escalated to human (no more agent seats)";
  if (fields.hold === STUCK_HOLD && fields.resolve !== "retry") return `held as stuck (${fields.stuck_reason || "see stuck.md"})`;
  return null;
}

export async function stuckHoldGate(root: string, slice: FactorySlice, ports: Pick<TickPaseo, "steer"> = {}): Promise<TickResult | null> {
  const fields = fieldsOf(root, slice);
  if (fields.hold !== STUCK_HOLD) return null;
  const refuse = async (what: string, why: string, next: string) => {
    writeSliceState(root, slice.mission, slice.id, { run: false });
    writeFrontmatter(stateFile(root, slice), { resolve: null, resolved_by: null, escalated: "refused" });
    await Promise.resolve().then(() => ports.steer?.(`Slice ${slice.id}: ${what} was refused (${why}). It stays held; see stuck.md. ${next}`, slice.mission)).catch(() => undefined);
    return { kind: "waiting", slice: slice.id, why: `${what} was refused (${why})` } satisfies TickResult;
  };
  if (fields.resolve === "ship-proven") {
    const why = shipProvenRefusal(root, slice, fields);
    if (why) return refuse("shipping the proven part", why, "The human decides what happens next.");
    const followUp = join(sliceDir(root, slice.mission, fields.follow_up), "state.md");
    if (frontmatter(readText(followUp)).follow_up_of !== slice.id) writeFrontmatter(followUp, { follow_up_of: slice.id });
    return release(root, slice, fields, { ship_proven: "on", ship_proven_used: "on" });
  }
  if (fields.resolve !== "retry") return { kind: "waiting", slice: slice.id, why: `it is held as stuck (${fields.stuck_reason || "see stuck.md"})` };
  const bySupervisor = fields.resolved_by === "supervisor";
  const supervisorRetries = count(fields.supervisor_retries);
  const supervisorMayRetry =
    fields.stuck_reason === "stalls" || fields.stuck_reason === "rounds" || fields.stuck_reason === "no-progress";
  if (bySupervisor && (!supervisorMayRetry || supervisorRetries >= SUPERVISOR_RETRIES)) {
    const why = !supervisorMayRetry
      ? `a ${fields.stuck_reason || "stuck"} hold needs the human`
      : "it already used its one supervisor retry";
    return refuse("the supervisor's retry", why, "Only the human can retry it now.");
  }
  return release(root, slice, fields, bySupervisor ? { supervisor_retries: String(supervisorRetries + 1) } : {});
}

// Why `resolve: ship-proven` can't release this slice, or null when it can. It is the default for a ship slice that ran
// out of rounds or made no progress, used once per slice, and never on a follow-up (so follow-ups can't chain). It needs
// `follow_up: <slice id>` naming the slice that will carry the unproven rest, which must already exist.
export function shipProvenRefusal(root: string, slice: FactorySlice, fields: Record<string, string>): string | null {
  if (slice.state.kind !== "ship") return "only a ship slice opens a PR; close a scout with its proven pack instead";
  if (fields.stuck_reason !== "rounds" && fields.stuck_reason !== "no-progress") return `a ${fields.stuck_reason || "stuck"} hold is not one to ship from`;
  if (fields.ship_proven_used === "on") return "it already shipped its proven part once";
  if (fields.follow_up_of) return `it is itself the follow-up of ${fields.follow_up_of}`;
  const followUp = (fields.follow_up ?? "").trim();
  if (!followUp || followUp === slice.id) return "it needs `follow_up: <slice id>` naming the follow-up slice";
  if (!existsSync(join(sliceDir(root, slice.mission, followUp), "state.md"))) return `the follow-up slice ${followUp} does not exist yet`;
  return null;
}

// Clears the hold for one more round with a fresh restart count, plus `extra`.
function release(root: string, slice: FactorySlice, fields: Record<string, string>, extra: Record<string, string | null>): null {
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
    // Released after the human captured it: agent rounds go on from that evidence.
    ...(fields.capture_hold === "on" ? { capture: "done", capture_hold: null } : {}),
    ...extra,
  };
  if (caps) {
    // One more of whichever cap stopped it, counted from where the slice is now.
    patch.round_allow = String(Math.max(0, count(fields.failed_rounds) + 1 - caps.rounds));
    patch.scout_review_allow = String(Math.max(0, count(fields.scout_review_fails) + 1 - caps.scoutReviews));
  }
  writeFrontmatter(stateFile(root, slice), patch);
  // A held slice runs no seat, so the agent its story still names is stale and would keep a finished seat from leaving build.
  const story = slice.state.story;
  if (story && existsSync(story) && frontmatter(readText(story)).agent) writeFrontmatter(story, { agent: null });
  return null;
}

const ADVICE: Record<StuckReason, string> = {
  stalls:
    "The seat keeps stopping without progress. That is usually the setup, not the code: check the preview site, the browser debugging port, a waiting permission prompt, or a seat running the wrong steps. Fix that, then retry.",
  "needs-human":
    "Agents could not produce evidence the reviewer accepts. Capture the behavior by hand (a person performs it while the capture runs), save it in the evidence folder, then retry so review runs on it.",
  "no-progress":
    "This round failed the same way as the last one, so another agent round would most likely repeat it. Default for a ship slice: ship the proven part (see Choices) and move the open list to a small follow-up slice.",
  "human-capture":
    "This behavior needs a person to perform it, so no agent round was spent. Perform it while the capture runs, save the evidence in the slice's evidence folder, then write `resolve: retry` and `run: on`. Agent rounds then go on from your capture.",
  "fails-on-base":
    "Every failing check also fails on the base branch, so the story's code is not what breaks it and no round was spent. Fix the environment or the existing test (or open a separate fix), then write `resolve: retry` and `run: on`.",
  setup:
    "A Verify command hit its time limit (host load or a hang), not a code failure; no round was spent. Check the host, then write `resolve: retry` and `run: on`.",
  rounds:
    "Three rounds did not get it over the line. Default for a ship slice: ship the proven part (see Choices) and move the open list to a small follow-up slice.",
};

function proofHighlights(proof: string): string[] {
  const lines = proof.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("- ") && !/^- (build|test)-done$/.test(line));
  return lines.slice(-PROVEN_LINES).map((line) => (line.length > 240 ? `${line.slice(0, 237)}...` : line));
}

function openItems(root: string, slice: FactorySlice): string[] {
  const worktreeState = slice.state.worktree ? readText(sliceHarness(root, slice).state) : "";
  const findings = /## Review findings\n([\s\S]*?)(\n## |$)/.exec(worktreeState)?.[1] ?? "";
  const open = findings.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("- [ ]"));
  const status = statusSection(worktreeState).split("\n").map((line) => line.trim()).filter(Boolean);
  const qa = readMarker(worktreeState).marker === "test-failed" ? status.slice(1).map((line) => `- QA: ${line}`) : [];
  return [...open, ...qa];
}

export function stuckReport(root: string, slice: FactorySlice, fields: Record<string, string>, reason: StuckReason, detail: string, now: Date, worktree = ""): string {
  const proven = proofHighlights(slice.proof);
  const open = openItems(root, slice);
  return [
    `# Stuck: ${slice.id}`,
    "",
    `- When: ${now.toISOString()}`,
    `- Reason: ${reason}: ${detail}`,
    `- Phase: ${slice.state.phase}, failed rounds ${count(fields.failed_rounds)}, restarts this round ${count(fields.respawns)}, seats started ${slice.state.attempt}`,
    ...(slice.state.stall ? [`- Last stall: ${slice.state.stall}`] : []),
    ...(reason === "stalls" && worktree && fields.head && worktree !== fields.head
      ? [`- Worktree head: ${worktree.slice(0, 7)} (recorded head: ${fields.head.slice(0, 7)})`]
      : []),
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
    "The supervisor (Quick Builder) reads this first (logs/ read-only). For `stalls`, `rounds`, or `no-progress` it may send one targeted fix round (`resolve: retry`, `resolved_by: supervisor`, `run: on`); then auto-split if still stuck and there is new passing work (see factory policy).",
    "",
    "- **Ship the proven part (default for a ship slice stopped by `rounds` or `no-progress`):** the manager creates a small follow-up slice for the open list (normal round cap, after the next scout if the queue says so), then writes `resolve: ship-proven`, `follow_up: <follow-up slice id>` and `run: on` here. One more round runs: failing tests this story added are skipped as `TODO(<follow-up>)`, QA runs the full browser suite, review accepts those skips, then the PR goes up and merges once everything is green (unless `hold: no-pr`). A test that passed on the base branch may never be skipped. Once per slice; a follow-up can't ship this way.",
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
  ports: Pick<TickPaseo, "steer">,
  reason: StuckReason,
  detail: string,
  now = new Date(),
  extra: Record<string, string | null> = {},
): Promise<TickResult> {
  writeSliceState(root, slice.mission, slice.id, { run: false, agent: null, seat: null, idle_since: null });
  writeFrontmatter(stateFile(root, slice), { hold: STUCK_HOLD, stuck_reason: reason, stuck_at: now.toISOString(), resolve: null, resolved_by: null, escalated: null, ...extra });
  const fields = fieldsOf(root, slice);
  writeFileSync(join(sliceDir(root, slice.mission, slice.id), "stuck.md"), stuckReport(root, slice, fields, reason, detail, now, await worktreeHead(slice.state.worktree)), "utf8");
  const shipDefault = slice.state.kind === "ship" && (reason === "rounds" || reason === "no-progress") && !fieldsOf(root, slice).follow_up_of && fieldsOf(root, slice).ship_proven_used !== "on";
  const next = shipDefault
    ? "Default: ship the proven part. Create a small follow-up slice for the open list, then write `resolve: ship-proven`, `follow_up: <its id>` and `run: on` here (see stuck.md)."
    : "Do not clear the hold or retry it; move on to the next slice. The supervisor reviews it and the human decides.";
  const line = `Slice ${slice.id} is stuck (${reason}): ${detail} It is held at run: off; see stuck.md in its folder. ${next}`;
  await Promise.resolve().then(() => ports.steer?.(line, slice.mission)).catch(() => undefined);
  return { kind: "waiting", slice: slice.id, why: `it is stuck (${reason})` };
}

// The extra lines a seat gets while its slice ships only its proven part (`ship_proven: on`, after `resolve: ship-proven`).
// `stateText` is the slice's state.md. Empty when the slice isn't shipping proven work.
export function shipProvenLines(stateText: string, seat: string, fullAtShip = false): string[] {
  const fields = frontmatter(stateText);
  if (fields.ship_proven !== "on") return [];
  const followUp = fields.follow_up || "the follow-up slice";
  const tag = `TODO(${followUp})`;
  const common = [
    `This round ships only the proven part of the story. The unproven rest moves to ${followUp}.`,
    `Only a test this story added may be skipped, marked as a skipped to-do with \`${tag}\` in its name or reason (for example \`test.fixme\` or \`test.skip\`). A test that passes on the base branch and now fails is a regression: do not skip it, set the slice's \`## Status\` to blocked and say so in \`proof.md\`.`,
  ];
  if (seat === "builder")
    return [
      ...common,
      `Do not try to fix the remaining failures. Skip each failing test this story added as above, keep the proven change as it is, and make sure it works on its own without the unproven rest. Commit, then write \`build-done\`.`,
    ];
  if (seat === "qa")
    return [
      ...common,
      fullAtShip
        ? `Run this story's browser tests and the specs for the areas it touches; the plugin runs the full suite on the PR head at ship and the PR waits for it. Tests skipped with \`${tag}\` are expected. \`test-done\` only when everything else is green.`
        : `Run the repo's full browser (e2e) suite, not only the checks the spec names. Tests skipped with \`${tag}\` are expected. \`test-done\` only when everything else is green.`,
    ];
  if (seat === "reviewer")
    return [
      ...common,
      `Tests skipped with \`${tag}\` are intentional; do not raise them. Do raise any skipped test that is not new in this story, and any proven change that doesn't work on its own. The PR must not close the ticket: ${followUp} still owes the rest.`,
    ];
  return common;
}
