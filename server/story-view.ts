// The Story page's view builders (H7), pure over a story file and injected readers.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readSection } from "../shared/story-method";
import { readOutcome } from "../shared/story-outcome";
import type { ActivityEntry, AgentLogView, CardView, CoverageSnapshot, StoryLink, StoryRef, StoryVerifyRun, StoryView, TrailNode } from "../shared/control-room";
import type { TelemetryRow } from "./context-telemetry";
import type { VerifyRun } from "../shared/verify";
import { attentionFor } from "../shared/attention";
import { attentionStory } from "./attention-sources";
import { decisionRow } from "./decision-log";
import { plainName, readCoverageSnapshot } from "./coverage-snapshot";
import { PHASES_DIR, dirsIn, initiativesDir, readStoryFiles } from "./harness-layout";
import type { NumstatFile } from "./landed";
import { storyRecordDir } from "./story-record";
import { readVerifyRuns } from "./verify-store";
const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

type TrailStory = { id: string; meta: Record<string, string>; body: string };
type TrailInput = { activity: ActivityEntry[]; live: "live" | "not-live" | "unknown"; /** The story's recorded Verify runs, for the Verified node's re-verified count. */ verifyRuns?: { sha: string; ok: boolean }[]; /** The story's `step.end` rows (durations) and `turn` / `turn.stopped` rows (slowest tool calls), for Planned, Implemented and Reviewed. */ steps?: TelemetryRow[] };

// Which trail node a step's time counts toward; other steps (verify and so on) have no node.
const STEP_NODE: Record<string, TrailNode["key"]> = { plan: "planned", implement: "implemented", fix: "implemented", review: "reviewed" };

// How far a story status has got: the index of its current trail node (7 = past the end).
const AT: Record<string, number> = { todo: 0, planning: 0, "awaiting-approval": 0, implementing: 1, reviewing: 2, "pr-open": 5, merged: 7 };

export function storyTrail(story: TrailStory, input: TrailInput): TrailNode[] {
  const { meta } = story;
  const blocked = meta.status === "blocked";
  const status = blocked ? meta.blocked_from || "todo" : meta.status || "todo";
  const at = AT[status] ?? 0;
  const merged = status === "merged";
  const round = Number(meta.round) || 1;
  const outcome = readOutcome(story.body);
  const plan = meta.worktree ? readSection(readText(join(meta.worktree, ".harness", "state.md")), "Plan").trim() : "";
  const findings = outcome.entries.filter((entry) => /^Review round/.test(entry.title)).flatMap((entry) => [entry.title, ...entry.lines]);
  const firstAt = (pattern: RegExp) =>
    input.activity.filter((e) => e.story === story.id && pattern.test(e.text)).map((e) => e.at).sort()[0] ?? null;
  const lastAt = (pattern: RegExp) =>
    input.activity.filter((e) => e.story === story.id && pattern.test(e.text)).map((e) => e.at).sort().pop() ?? null;
  const secondNotes = [
    meta.second_review_sha ? `Second review: ${[meta.second_review_profile, `at ${meta.second_review_sha.slice(0, 7)}`].filter(Boolean).join(" ")}` : "",
    meta.second_review_skipped ? `Second review skipped: ${meta.second_review_skipped}` : "",
  ].filter(Boolean);
  const ciFailed = blocked && meta.block_kind === "ci";

  // Summed over the node's step.end rows; null when none carries a durationMs (missing is unknown, never zero).
  const durationOf = (key: TrailNode["key"]) => {
    const times = (input.steps ?? []).filter((r) => r.event === "step.end" && r.step && STEP_NODE[r.step] === key && typeof r.durationMs === "number").map((r) => r.durationMs as number);
    return times.length > 0 ? times.reduce((a, b) => a + b, 0) : null;
  };
  // The node's 3 slowest calls over its turn rows; null when no row carries `toolMs`.
  const slowOf = (key: TrailNode["key"]) => {
    const calls = (input.steps ?? []).filter((r) => (r.event === "turn" || r.event === "turn.stopped") && r.step && STEP_NODE[r.step] === key).flatMap((r) => r.toolMs ?? []);
    return calls.length > 0 ? calls.sort((a, b) => b.ms - a.ms).slice(0, 3) : null;
  };
  // The providers whose turn rows for the node say their tool times could not be read; absent when none do.
  const unavailableOf = (key: TrailNode["key"]) => {
    const providers = (input.steps ?? []).filter((r) => (r.event === "turn" || r.event === "turn.stopped") && r.step && STEP_NODE[r.step] === key && r.toolMsUnavailable).map((r) => r.toolMsUnavailable as string);
    return providers.length > 0 ? { slowToolsUnavailable: [...new Set(providers)].sort() } : {};
  };
  const node = (index: number, key: TrailNode["key"], label: string, time: string | null, detail: string | null, withRound = false): TrailNode => ({
    key,
    label: withRound ? `${label} (round ${round})` : label,
    state: index === 5 && ciFailed ? "failed" : merged || index < at ? "done" : index === at ? "current" : "todo",
    round: withRound ? round : null,
    at: index <= at || merged || (index === 5 && ciFailed) ? time : null,
    detail,
    durationMs: durationOf(key),
    slowTools: slowOf(key),
    ...unavailableOf(key),
  });

  const passedRuns = (input.verifyRuns ?? []).filter((r) => r.ok).length;
  const verifiedSha = meta.verified_sha || "";
  const verifiedState: TrailNode["state"] =
    meta.verify === "failed" ? "failed"
      : meta.verify === "passed" && verifiedSha && verifiedSha === meta.verify_sha ? "done"
      : status === "pr-open" ? "current"
      : merged ? "done" : "todo";
  const verifiedDetail = verifiedSha ? [verifiedSha.slice(0, 7), passedRuns > 1 ? `re-verified ${passedRuns - 1} ${passedRuns === 2 ? "time" : "times"}` : ""].filter(Boolean).join("\n") : null;
  const mergedAt = meta.merged_at || null;
  const live = input.live === "live";
  return [
    node(0, "planned", "Planned", firstAt(/approved/) ?? lastAt(/^Plan started/), plan || null),
    node(1, "implemented", "Implemented", meta.step === "implement" && meta.step_started_at ? meta.step_started_at : lastAt(/^Implement started/), null, true),
    node(2, "reviewed", meta.second_review ? `Second review · ${meta.second_review}` : "Reviewed", meta.step === "review" && meta.step_started_at ? meta.step_started_at : lastAt(/^(Review|Second review · .*) started/), [...findings, ...secondNotes].join("\n") || null, true),
    { ...node(3, "verified", "Verified", verifiedState === "done" ? meta.verified_at || null : null, verifiedDetail), state: verifiedState },
    node(4, "pr", "PR", firstAt(/opened PR/), meta.pr ? `PR #${meta.pr}` : null),
    node(5, "ci", "CI", ciFailed ? meta.blocked_at || null : firstAt(/opened PR/), meta.ci ? `CI ${meta.ci}` : null),
    node(6, "merged", "Merged", mergedAt, null),
    { key: "live", label: "Live", state: merged && live ? "done" : "todo", round: null, at: null, detail: merged ? (input.live === "unknown" ? "Unknown" : live ? null : "Not live yet") : null },
  ];
}

export type StoryViewDeps = {
  repo: string;
  initiative: string;
  id: string;
  numstat: (repo: string, commit: string) => Promise<NumstatFile[] | null>;
  worktreeNumstat: (worktree: string, base: string) => Promise<NumstatFile[] | null>;
  live: (repo: string, commit: string | null) => Promise<"live" | "not-live" | "unknown">;
  activity: () => ActivityEntry[];
  card: (ref: StoryRef) => CardView | null;
  snapshot?: (initiativeDir: string, id: string) => CoverageSnapshot | null;
  /** The story's recorded Verify runs, newest first; defaults to the run store. */
  verifyRuns?: (initiativeDir: string, id: string) => VerifyRun[];
  /** The story record folder when one exists; defaults to the folder under the home `.orchestrator/stories`. */
  recordPath?: (repo: string, initiative: string, id: string) => string | null;
  /** The story's step.end telemetry rows for an initiative and story; omitted means no durations. */
  telemetry?: (initiative: string, id: string) => Promise<TelemetryRow[]>;
  /** Coverage read from the story's live worktree, used when no snapshot was written yet (an open story). */
  liveCoverage?: (worktree: string, base: string) => Promise<CoverageSnapshot["files"] | null>;
};

const defaultRecordPath = (repo: string, initiative: string, id: string) => {
  const dir = storyRecordDir(repo, initiative, id);
  return existsSync(dir) ? dir : null;
};

const listOf = (value: string | undefined) => (value ?? "").split(",").map((v) => v.trim()).filter(Boolean);

export async function buildStoryView(deps: StoryViewDeps): Promise<StoryView> {
  const initiativeDir = join(initiativesDir(deps.repo), deps.initiative);
  const all: { phase: string; id: string; meta: Record<string, string>; body: string }[] = [];
  for (const phase of dirsIn(join(initiativeDir, PHASES_DIR))) {
    for (const s of readStoryFiles(join(initiativeDir, PHASES_DIR, phase))) all.push({ phase, id: s.id, meta: s.meta, body: s.body });
  }
  const found = all.find((s) => s.id === deps.id);
  if (!found) return { notFound: `${deps.id} isn't in this initiative` };
  const { meta } = found;
  const link = (id: string): StoryLink => ({ id, title: all.find((s) => s.id === id)?.meta.title || id });
  const commit = meta.merge_commit || null;
  const changed =
    meta.status === "merged"
      ? commit ? await deps.numstat(deps.repo, commit) : null
      : meta.worktree ? await deps.worktreeNumstat(meta.worktree, meta.base || "origin/main") : null;
  const snapshot = (deps.snapshot ?? readCoverageSnapshot)(initiativeDir, deps.id);
  const coverageFiles = snapshot?.files ?? (meta.status !== "merged" && meta.worktree && deps.liveCoverage ? await deps.liveCoverage(meta.worktree, meta.base || "origin/main") : null);
  const covered = new Map((coverageFiles ?? []).map((f) => [f.path, f]));
  const files = (changed ?? []).map((f) => ({ path: f.path, added: f.added, removed: f.removed, untested: covered.get(f.path)?.untestedChanged ?? null, pct: covered.get(f.path)?.code ? covered.get(f.path)?.pct ?? null : null }));
  const pr = Number.parseInt(meta.pr ?? "", 10);
  const header = {
    id: found.id,
    title: meta.title || found.id,
    status: meta.status || "todo",
    phase: found.phase,
    pr: Number.isFinite(pr) ? pr : null,
    step: meta.step || null,
    round: Number(meta.round) || null,
  };
  const runs = (deps.verifyRuns ?? readVerifyRuns)(initiativeDir, deps.id);
  const verify: StoryVerifyRun[] = runs.map((r) => ({
    sha: r.sha.slice(0, 7), trigger: r.trigger, at: r.at, ok: r.ok, reason: r.reason,
    commands: r.commands.map((c) => ({ cmd: c.cmd, exit: c.exit, ms: c.ms, tail: c.tail })),
    outOfScope: typeof r.scope === "object" ? [...r.scope.outOfScope] : [],
    flaky: r.testorch?.flaky ?? [], groups: (r.testorch?.groups ?? []).map((g) => ({ cause: g.cause, tests: [...g.tests] })), coverage: r.coverage ?? null,
  }));
  const activity = deps.activity();
  const trail = storyTrail(found, { activity, live: await deps.live(deps.repo, commit), verifyRuns: runs, steps: await (deps.telemetry?.(deps.initiative, deps.id) ?? Promise.resolve([])).catch(() => []) });
  const outcome = readOutcome(found.body);
  const trace = [
    `${header.id}: ${header.title}`,
    `Status: ${header.status}${header.pr ? ` (PR #${header.pr})` : ""}`,
    ...trail.map((n) => `${n.label}: ${n.state}${n.at ? ` at ${n.at}` : ""}`),
    ...outcome.entries.flatMap((e) => [e.title, ...e.lines.map((l) => `  ${l}`)]),
  ].join("\n");
  return {
    header,
    trail,
    files,
    lineage: {
      dependsOn: listOf(meta.depends_on).map(link),
      discoveredFrom: meta.discovered_from ? link(meta.discovered_from) : null,
      discovered: all.filter((s) => s.meta.discovered_from === deps.id).map((s) => link(s.id)),
    },
    outcome: { reviewRounds: outcome.reviewRounds, fixAttempts: outcome.fixAttempts, failedChecks: outcome.failedChecks, entries: outcome.entries.map((e) => ({ title: e.title, lines: [...e.lines] })) },
    card: deps.card({ repo: deps.repo, initiative: deps.initiative, storyId: deps.id }),
    verify,
    decisions: activity
      .filter((e) => e.story === deps.id)
      .sort((a, b) => a.at.localeCompare(b.at))
      .map(decisionRow),
    attention: attentionFor([attentionStory(deps.repo, deps.initiative, deps.id, meta, activity.filter((e) => e.story === deps.id), runs[0], snapshot)], 0),
    recordPath: (deps.recordPath ?? defaultRecordPath)(deps.repo, deps.initiative, deps.id),
    trace,
  };
}

/** The api/story answer: `repo` only if listed, `initiative` and `id` only as plain names. Null means the request is refused. */
export async function resolveStory(deps: Omit<StoryViewDeps, "repo" | "initiative" | "id"> & { repos: string[]; repo?: string; initiative?: string; id?: string }): Promise<StoryView | null> {
  const { repos, repo, initiative, id, ...rest } = deps;
  if (!repo || !repos.includes(repo) || !plainName(initiative) || !plainName(id)) return null;
  return buildStoryView({ ...rest, repo, initiative, id });
}

const NOT_CONNECTED_LOG = "Not connected — open the Control Room from Paseo";
const clock = (timestamp: unknown) => (typeof timestamp === "string" && /T(\d\d:\d\d:\d\d)/.exec(timestamp)?.[1]) || "";

/** One text line per readable timeline entry (time, then what the agent said or did); unreadable entries are skipped. */
export function agentLogText(entries: readonly unknown[]): string {
  const lines: string[] = [];
  for (const raw of entries) {
    const entry = raw as { item?: { type?: string; text?: string; status?: string; detail?: { type?: string; command?: string; filePath?: string } | null } | null; timestamp?: unknown } | null;
    const item = entry?.item;
    if (!item || typeof item !== "object") continue;
    let what: string | null = null;
    if (typeof item.text === "string" && item.text) what = item.text;
    else if (item.type === "tool_call" && item.detail) {
      const { detail } = item;
      const verb = detail.type === "shell" ? `Ran ${detail.command ?? ""}` : detail.type === "edit" ? `Edited ${detail.filePath ?? ""}` : detail.type === "read" ? `Read ${detail.filePath ?? ""}` : `Used ${detail.type ?? "a tool"}`;
      what = item.status ? `${verb.trim()} (${item.status})` : verb.trim();
    }
    if (what) lines.push(`${clock(entry?.timestamp)} ${what}`.trim());
  }
  return lines.join("\n");
}

export type AgentLogDeps = {
  repos: string[];
  repo?: string;
  initiative?: string;
  story?: string;
  /** The Paseo timeline reader; null when not connected. */
  tail: ((agent: string, options: { limit: number }) => Promise<{ entries: unknown[]; error: string | null } | null>) | null;
};

/** The api/agent-log answer for a story's own agent (its `agent`, else `conflict_fixer`), never an id from the request. Null means refused. */
export async function resolveAgentLog(deps: AgentLogDeps): Promise<AgentLogView | null> {
  const { repos, repo, initiative, story, tail } = deps;
  if (!repo || !repos.includes(repo) || !plainName(initiative) || !plainName(story)) return null;
  if (!tail) return { text: null, disabled: NOT_CONNECTED_LOG };
  const dir = join(initiativesDir(repo), initiative);
  for (const phase of dirsIn(join(dir, PHASES_DIR))) {
    const found = readStoryFiles(join(dir, PHASES_DIR, phase)).find((s) => s.id === story);
    if (!found) continue;
    const agent = found.meta.agent || found.meta.conflict_fixer;
    if (!agent) return { text: null, disabled: "This story has no agent yet" };
    const page = await tail(agent, { limit: 50 }).catch(() => null);
    return page ? { text: agentLogText(page.entries), disabled: null } : { text: null, disabled: "The agent's log could not be read" };
  }
  return { text: null, disabled: `${story} isn't in this initiative` };
}
