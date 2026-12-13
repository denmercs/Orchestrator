import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { appendActivity } from "../activity-log";
import { LOOP_AGENT_KIND } from "../../shared/initiative-loop";
import { phaseLabel } from "../../shared/orchestration";
import { type TelemetryRow } from "../context-telemetry";
import { type RunnerProfiles } from "../agent-runner";
import { type StuckSignal } from "../../shared/stuck";
import { type BlockCause } from "../../shared/block-cause";
import { appendOutcome, type OutcomeEvent } from "../../shared/story-outcome";
import { PHASES_DIR, PHASE_FILE, dirsIn, frontmatter, initiativeTitle, readStoryFiles, writeFrontmatter } from "../harness-layout";
import { MARKERS, type StoryContext } from "../../shared/story-method";
import type { LoopHost, LoopSession } from "../../shared/loop-host";
import { edge } from "../story-tree";

// How long a parent may sit waiting on a subagent before the tick counts it as stalled: a subagent that
// died never wakes its parent.
export const SUBAGENT_WAIT_MS = 30 * 60_000;

export type StoryFile = ReturnType<typeof readStoryFiles>[number];
export type StoryRef = { repo: string; initiative: string; storyId: string };
export type Initiative = { root: string; slug: string; dir: string };

export const KIND = LOOP_AGENT_KIND;
export const SLUG = /^[a-z0-9][a-z0-9-]*$/;
export const ACTIVE = new Set(["planning", "awaiting-approval", "implementing", "reviewing", "pr-open"]);
// The statuses whose step session the loop supervises. awaiting-approval waits on you and pr-open
// has its own watcher.
export const SUPERVISED = new Set(["planning", "implementing", "reviewing"]);
export const SUPERVISED_STEPS = new Set<string>(["plan", "diagnose", "implement", "review"]);
// The markers a supervised step answers with; reconcile acts on each of them.
export const STEP_ANSWERS: Record<string, string[]> = {
  plan: [MARKERS.planDone],
  diagnose: [MARKERS.diagnoseDone, MARKERS.diagnoseBlocked],
  implement: [MARKERS.implementDone, MARKERS.implementBlocked],
  review: [MARKERS.reviewDone, MARKERS.reviewFailed],
};
// The markers that mean a step finished its work (the blocked ones are not).
export const STEP_DONE: Record<string, string[]> = {
  plan: [MARKERS.planDone],
  diagnose: [MARKERS.diagnoseDone],
  implement: [MARKERS.implementDone],
  review: [MARKERS.reviewDone, MARKERS.reviewFailed],
  pr: [MARKERS.prDone],
};
// How a phase's handler says it ended: pass or fail follow the tree's edge, again restarts the phase on its next cycle.
export type Outcome = { kind: "pass"; unfixed?: string[] } | { kind: "fail"; round: number } | { kind: "again" } | { kind: "stay" } | { kind: "block"; reason: string; cause: BlockCause; at?: BlockKind };
export const PASS: Outcome = { kind: "pass" };
export const STAY: Outcome = { kind: "stay" };
export const PERMISSION = "permission";
// How long before the loop first saw a plan limit a given-up block can be and still be put down to it.
export const LIMIT_GRACE_MS = 30 * 60 * 1000;
export const execFileAsync = promisify(execFile);

// Ends a loop agent's prompt when a fresh compact restarts its step in a new session.
export const RESUME_LINE = "Resume from `.harness/state.md`. An earlier session for this step ran out of context.";

// The runner helpers read profiles through the host, not a Paseo handle.
export const profilesOf = (host: LoopHost): RunnerProfiles => ({ config: { get: () => host.readRunnerProfiles() } });

export const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

export const phaseDirs = (init: Initiative) => dirsIn(join(init.dir, PHASES_DIR)).map((name) => join(init.dir, PHASES_DIR, name));
export const phaseMeta = (phaseDir: string) => frontmatter(readText(join(phaseDir, PHASE_FILE)));
// A worktree the loop can still use: the folder is there and is a git checkout. An archived workspace can leave the
// folder behind without its `.git`, and git or gh run there would fail, so it counts as gone.
export const isCheckout = (worktree: string | undefined): worktree is string => Boolean(worktree) && existsSync(join(worktree as string, ".git"));

export const isMerged = (story: StoryFile) => story.meta.status === "merged";

export const todoStories = (phaseDir: string) => readStoryFiles(phaseDir).filter((story) => (story.meta.status || "todo") === "todo");

export async function git(cwd: string, args: string[]) {
  const { stdout } = await execFileAsync("git", args, { cwd, timeout: 20_000 });
  return stdout.trim();
}

// initiative.md `base:` wins; otherwise the remote's default branch.
export async function baseBranch(init: Initiative) {
  const set = frontmatter(readText(join(init.dir, "initiative.md"))).base;
  if (set) return set.startsWith("origin/") ? set : `origin/${set}`;
  return (await git(init.root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "")) || "origin/main";
}

// initiative.md `approve: auto` lets the loop approve each story's plan itself instead of waiting at the plan gate.
export function autoApprovesPlans(init: Initiative) {
  return frontmatter(readText(join(init.dir, "initiative.md"))).approve?.toLowerCase() === "auto";
}

export function storyContext(init: Initiative, phaseDir: string, story: StoryFile): StoryContext {
  const meta = phaseMeta(phaseDir);
  const architecture = join(phaseDir, "architecture.md");
  return {
    id: story.id,
    title: story.meta.title || story.id,
    body: story.body,
    ticketKey: story.meta.jira || null,
    ticketUrl: story.meta.jira_url || null,
    storyFile: story.path,
    storiesDir: join(phaseDir, "stories"),
    phaseLabel: phaseLabel(meta.phase ?? ""),
    phaseTitle: meta.title ?? "",
    architectureFile: existsSync(architecture) ? architecture : null,
    initiativeTitle: initiativeTitle(init.dir),
    initiativeFile: join(init.dir, "initiative.md"),
    branch: story.meta.branch ?? "",
    base: story.meta.base ?? "origin/main",
  };
}

export const stateFile = (worktree: string) => join(worktree, ".harness", "state.md");

// Keeps what happened to a story in its own file (## Outcome and its counters), which outlives the worktree.
export function recordOutcome(story: StoryFile, event: OutcomeEvent) {
  const text = readText(story.path);
  const next = appendOutcome(text, event);
  if (next !== text) writeFileSync(story.path, next, "utf8");
}

// `kind` names what blocked it, so the loop can tell its own give-up from the rest and Retry knows what
// to redo: `start` and `pr` and `ci` need no agent, `step` and `stuck` do. A permission wait has none.
// `cost-cap` is a story over its cost cap; `cost-cap-left` is the same block after Leave stopped.
// A step the loop gave up on: recover escalated a session or idle cause (or an older build's `retry-limit` block, still on disk).
const GAVE_UP_CAUSES: ReadonlySet<string> = new Set(["session-died", "provider-error", "context-full", "idle"]);
export const gaveUp = (meta: Record<string, string>) =>
  // Legacy: `retry-limit` is no longer a BlockKind, but story files written by an older build still carry it.
  meta.block_kind === "retry-limit" || (meta.block_kind === "step" && GAVE_UP_CAUSES.has(meta.block_cause ?? ""));
export type BlockKind = "start" | "pr" | "ci" | "step" | "stuck" | "cost-cap" | "cost-cap-left" | "manager-pause";
// What the cost cap needs: the base cap in dollars and the telemetry rows to total a story's spend from.
export type ReadCost = { cap: () => number | Promise<number>; rows: () => TelemetryRow[] | Promise<TelemetryRow[]> };
// A story's cost cap, from its frontmatter: its own `cost_cap_usd` once Continue has raised it, else the base cap.
export function storyCap(meta: Record<string, string>, base: number) {
  const own = Number(meta.cost_cap_usd);
  return own > 0 ? own : base;
}
// One loop line in the story's initiative activity log (the initiative dir is four levels above the story file).
export function logLoop(story: { path: string; id: string }, text: string, who: "loop" | "you" = "loop") {
  const dir = dirname(dirname(dirname(dirname(story.path))));
  appendActivity(dir, { at: new Date().toISOString(), who, text, story: story.id, initiative: basename(dir) });
}
// `cause` names why (shared/block-cause.ts); `kind` still says what Retry redoes.
// A permission wait is answered in the session, so it passes `record = false` and stays out of ## Outcome.
export function block(story: StoryFile, reason: string, cause: BlockCause, kind?: BlockKind, record = true, signal?: StuckSignal, alert?: BlockCause) {
  if (record) recordOutcome(story, { kind: "blocked", reason });
  writeFrontmatter(story.path, {
    status: "blocked",
    blocked_reason: reason,
    // A re-block of a blocked story keeps where it was blocked from, never "blocked".
    blocked_from: story.meta.status === "blocked" ? story.meta.blocked_from || "todo" : story.meta.status ?? "todo",
    block_kind: kind ?? null,
    block_cause: cause,
    blocked_at: new Date().toISOString(),
    ...(signal ? { stuck_signal: signal } : {}),
    // Always written: a block that isn't one of the four exceptions must not inherit an earlier block's `alert`.
    alert: alert ?? null,
  });
  logLoop(story, `Loop blocked ${story.id}${kind ? ` (${kind})` : ""}`);
}

// The hook Phase 5's org-rule check calls when a rule is violated: a guardrail block that alerts the person.
export function blockOnGuardrail(story: StoryFile, rule: string, reason: string) {
  block(story, `Guardrail ${rule}: ${reason}`, "guardrail", "step", true, undefined, "guardrail");
}

// A stopped initiative still records merges and CI for PRs it opened.
export function hasOpenPr(init: Initiative) {
  return phaseDirs(init).some((dir) => readStoryFiles(dir).some((story) => story.meta.status === "pr-open"));
}

export const FACTORY_OWNS = (story: StoryFile) => `${story.id} belongs to a factory slice.`;

// What a story control returns: an error (null when it worked) and the story's state as the file has it.
export type StoryControlResult = { error: string | null; status: string | null };
export type PhaseRef = { repo: string; initiative: string; phase: string };
// `realDependencies` (release only) lists todo stories whose `blocked_by` is a real dependency, left untouched.
export type PhaseControlResult = {
  error: string | null;
  held: boolean;
  realDependencies?: { storyId: string; blockedBy: string }[];
};

export const isDeadSession = (session: LoopSession | null) =>
  !session || Boolean(session.archivedAt) || session.status === "closed" || session.status === "error";

// Asks again before a dead read counts: a second refreshSession, then the host's agent list. Gone only
// when the second read is dead too and the list doesn't show the agent live. A host that doesn't
// answer either one (undefined, a throw) says nothing, so that is "not gone" and the next tick asks again.
export async function confirmGone(loopHost: LoopHost, agentId: string) {
  try {
    const again = await loopHost.refreshSession(agentId);
    if (again === undefined || !isDeadSession(again)) return false;
    const listed = (await loopHost.listStepAgents()).find((agent) => agent.id === agentId);
    return !(listed && !listed.archivedAt && ["running", "initializing", "idle"].includes(listed.status ?? ""));
  } catch {
    return false;
  }
}

