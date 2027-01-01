import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import type { AttentionItem } from "./attention";

// The Control Room contract: the shapes the page, the Paseo badge and the action registry share. No Node imports.

// The control actions (see CONTEXT.md, "Control action"). Each takes a story reference.
export const CONTROL_ACTIONS = ["approve", "nudge", "restart", "retry", "leave", "resume-stuck",
  "resume-paused",
  "raise-cap",
  "grant-round",
  "pause-after-step",
  "pause-story",
  "resume-manager-pause",
  "hold-phase",
  "release-phase",
  "keep-story",
  "hold-story",
  "set-parallel",
  "undo",
  "pause-loop",
  "resume-loop",
  "merge",
  "fix-conflicts",
  "rerun-verify",
  "second-review",
] as const;
export type ActionName = (typeof CONTROL_ACTIONS)[number];

const CONFIRM_KINDS = ["cap", "round", "parallel", "merge", "conflict", "update", "release", "hold"] as const;
// The plugin actions take no story reference: they act on the plugin's own checkout, with or without Paseo.
export const PLUGIN_ACTIONS = ["update-plugin", "fetch-plugin", "rerun-tests", "recheck-compat"] as const;

export type ConfirmKind = (typeof CONFIRM_KINDS)[number];

export type StoryRef = { repo: string; initiative: string; storyId: string };
export type StepName = "plan" | "implement" | "review" | "pr" | "merge";

export type ButtonView = {
  // read-findings and leave-blocked are client-side: the page toggles or dismisses without posting.
  action: ActionName | "open-verify" | "open-pr" | "open-story" | "view-log" | "pause-story" | "read-findings" | "leave-blocked" | "update-plugin" | "fetch-plugin" | "show-changes";
  label: string;
  primary: boolean;
  confirm: ConfirmKind | null;
  // Why the button is disabled, e.g. "Not connected"; null when it works.
  disabled: string | null;
  // What the button posts: the story ref and fixed params.
  input: Record<string, unknown>;
};

export type CardKind =
  | "stuck"
  | "cap"
  | "round-limit"
  | "usage-pause"
  | "step-blocked"
  | "ci-gave-up"
  | "verify-failed"
  | "second-review-stale"
  | "pr-conflict"
  | "ready-to-merge"
  | "plan"
  | "new-story"
  | "paused"
  | "not-live";

export type CapInfo = { spentUsd: number; capUsd: number; nextCapUsd: number };

export type CardView = {
  key: string;
  kind: CardKind;
  kindLabel: string;
  // null for the not-live card.
  story: (StoryRef & { title: string; phase: string }) | null;
  // blocked_at, for the age.
  since: string | null;
  sentence: string;
  // Why it is blocked, in plain words, from the story's `block_cause`; null when none was recorded.
  cause: string | null;
  // Only for kind "cap"; no other card shows money.
  cap: CapInfo | null;
  // Only for kind "round-limit": the open blocking findings, for the inline Read findings.
  round: { findings: string[] } | null;
  // Exactly one primary.
  buttons: ButtonView[];
  ownedByFactory: boolean;
};

export type RunningView = {
  story: StoryRef & { title: string; phase: string };
  // Who runs it: the initiative loop, a factory slice that names the story, or an outside pipeline's slice.
  owner: "loop" | "factory" | "external";
  // A factory-owned run whose slice is listed under its mission in `factory`; the page shows it there, not as a pipeline row.
  underMission: boolean;
  step: StepName;
  round: number;
  startedAt: string | null;
  lastActivityAt: string | null;
  // No activity for 10 minutes.
  quiet: boolean;
  pr: number | null;
  ci: "pending" | "green" | "failing" | null;
  pauseAfterStep: boolean;
  // The usage pause's reset (ISO) while it is still ahead; null otherwise.
  pausedUntil: string | null;
  // Verify on the story PR head: the frontmatter status, the commit last proven, and the chip text (null before a PR).
  verify: "queued" | "running" | "passed" | "failed" | "skipped" | null;
  verifiedSha: string | null;
  verifyLabel: string | null;
};

export type LiveView = {
  state: "live" | "behind" | "unknown";
  // The revision the plugin loaded at; null when it could not be read.
  loaded: string | null;
  // Commits between the loaded revision and origin/<default> as of the last fetch.
  behind: number;
  // Merged story ids (of the plugin repo) whose merge commit is not in the loaded revision.
  notLive: string[];
  // The checkout is ahead of the loaded revision: pulled, but the plugin has not been reloaded.
  reloadNeeded: boolean;
  reason: string | null;
};

export type StoryLiveView = { id: string; state: "live" | "not-live" | "unknown"; reason: string | null };

// The api/live payload: the board LiveView plus the checkout state.
export type LiveStatus = LiveView & {
  head: string | null;
  // null when HEAD is detached
  branch: string | null;
  clean: boolean | null;
  defaultBranch: string | null;
  // origin/<default> as of the last fetch
  originHead: string | null;
  ahead: number | null;
  // mtime of FETCH_HEAD (ISO); null when never fetched
  fetchedAt: string | null;
  stories: StoryLiveView[];
};

export type BoardView = {
  connected: boolean;
  initiatives: { repo: string; slug: string; title: string; loop: "off" | "on" | "done" }[];
  phases: {
    repo: string;
    initiative: string;
    id: string;
    // The phase folder name, which phase actions take.
    dir: string;
    title: string;
    // Held only by the old marker (every todo story has blocked_by), not by hold: true.
    legacyHold: boolean;
    merged: number;
    total: number;
    state: "done" | "active" | "held" | "todo";
  }[];
  loop: {
    parallel: number;
    // The Paseo setting, and the Control Room override over it (null when none).
    parallelSetting: number;
    parallelOverride: number | null;
    inFlight: number;
    ready: number;
    paused: boolean;
    holdWindow: string | null;
    usagePausedUntil: string | null;
    // Stories whose usage pause has passed: what the banner's Resume now posts `resume-paused` for.
    usageResumable: StoryRef[];
  };
  // Most urgent first.
  needsYou: CardView[];
  running: RunningView[];
  // The factory missions with a slice running now (the harness repo's factory), each with those slices.
  factory: { id: string; outcome: string; slices: { id: string; phase: string; seat: string }[] }[];
  live: LiveView | null;
  autoConfirm: { cap: boolean; round: boolean; parallel: boolean };
  // The repo dropdown: every Paseo project, initiatives or not. Absent when the server sent none.
  picker?: RepoPicker;
};

// A repo's agent-compatibility score at one commit, with the checks it fails and how to fix each.
export interface CompatView {
  score: number;
  commit: string | null;
  failing: { label: string; fix: string }[];
}

// One repo in the dropdown. `agents` counts its running agents (worktrees included); `active` is agents > 0.
export type RepoOption = {
  root: string;
  name: string;
  hasInitiatives: boolean;
  active: boolean;
  agents: number;
  // The newest activity of any of its open agents (ISO), or null when none.
  lastActivityAt: string | null;
  // Its latest agent-compatibility score, or null when never scored.
  compat: CompatView | null;
};

// Active repos first, then the rest; `defaultRepo` is the one with the newest agent activity.
export type RepoPicker = { repos: RepoOption[]; defaultRepo: string | null };

// What POST api/plan-initiative answers: the architect's agent id, or why it did not start.
export type PlanInitiativeResult = { ok: boolean; error: string | null; epic: string | null; agentId: string | null };

// What the Update confirm shows: the checkout as it is now, and why a pull must not run (null when it may).
export type UpdateInfo = {
  loaded: string | null;
  branch: string | null;
  clean: boolean | null;
  behind: number;
  // Merged stories that would go live after the pull.
  stories: string[];
  refusal: string | null;
};

// A story's state as re-read from disk, so a refusal can redraw its card.
export type StoryState = { storyId: string; status: string; blockKind: string };

export type ActResult = {
  ok: boolean;
  error: string | null;
  // The story's current state; on refusal, what it is now.
  state: StoryState | null;
  agentId: string | null;
  undo: { token: string; expiresAt: string } | null;
  // A follow-up line for the person after an ok (e.g. reload the plugin after Update); absent otherwise.
  note?: string | null;
  // After a Re-check: the score it found, so the activity line is built from data, not from the note.
  score?: number;
  // With `error: "confirm"`: what the person must confirm before the action runs; otherwise null.
  confirm: ConfirmView | null;
};

// What a confirm asks the person: a message with the stories it affects (hold, release, parallel...), a cap raise (dollars), or one more review round.
export type ConfirmStory = { storyId: string; title: string };
export type ConfirmView =
  | { kind: Exclude<ConfirmKind, "cap" | "round" | "update">; message: string; stories: string[] }
  | { kind: "cap"; story: ConfirmStory; fromUsd: number; toUsd: number }
  | { kind: "round"; story: ConfirmStory; findings: string[]; round: number; limit: number }
  | { kind: "merge"; story: ConfirmStory; pr: number; headSha: string; ci: string; verify: string | null }
  | { kind: "conflict"; story: ConfirmStory; pr: number; branch: string; base: string }
  | { kind: "update"; update: UpdateInfo };

const storyRef = { repo: z.string(), initiative: z.string(), storyId: z.string() };
// `confirmed` answers a confirm: the same action posted again with it set goes ahead.
const confirmed = { confirmed: z.boolean().optional() };
// `capUsd` and `custom` belong to raise-cap: the chosen cap, and whether the person is typing their own.
// `headSha` belongs to merge: the PR head the person confirmed, so a moved head is refused.
const actFields = { ...storyRef, ...confirmed, capUsd: z.number().optional(), custom: z.boolean().optional(), headSha: z.string().optional() };
// Phase actions name a phase folder; undo names the token an earlier action returned.
const phaseFields = { repo: z.string(), initiative: z.string(), phase: z.string(), ...confirmed };
// Set parallel names the new count (1 to 4, or null for the Paseo setting) and the count the person saw.
// Pause loop and Resume loop name an initiative, not a story.
const loopFields = { repo: z.string(), initiative: z.string() };
const parallelFields = { n: z.number().int().min(1).max(4).nullable(), from: z.number().int(), ...confirmed };
// Pause after step says whether to mark or unmark; the other story actions have no extra field.
const actExtra: Partial<Record<ActionName, z.ZodRawShape>> = { "pause-after-step": { on: z.boolean() } };
const actShape = (action: ActionName): z.ZodRawShape =>
  action === "hold-phase" || action === "release-phase" ? phaseFields : action === "undo" ? { token: z.string() } : action === "set-parallel" ? parallelFields : action === "pause-loop" || action === "resume-loop" ? loopFields : { ...actFields, ...actExtra[action] };

const storyActions = CONTROL_ACTIONS.map((action) => z.object({ action: z.literal(action), ...actShape(action) })) as unknown as [
  z.ZodObject<{ action: z.ZodLiteral<ActionName> } & typeof actFields>,
  ...z.ZodObject<{ action: z.ZodLiteral<ActionName> } & typeof actFields>[],
];

// `set-auto-confirm` is a setting, not a story action: it takes no story reference.
const setAutoConfirmInput = z.object({ action: z.literal("set-auto-confirm"), kind: z.enum(["cap", "round"]), on: z.boolean() });

const updatePluginInput = z.object({ action: z.literal("update-plugin"), ...confirmed });
const fetchPluginInput = z.object({ action: z.literal("fetch-plugin"), ...confirmed });
// Rerun tests names the repo, and optionally the story whose worktree runs them.
const rerunTestsInput = z.object({ action: z.literal("rerun-tests"), repo: z.string(), initiative: z.string().optional(), storyId: z.string().optional() });

const recheckCompatInput = z.object({ action: z.literal("recheck-compat"), repo: z.string() });

export const controlActInput = z.discriminatedUnion("action", [...storyActions, setAutoConfirmInput, updatePluginInput, fetchPluginInput, rerunTestsInput, recheckCompatInput]);

const confirmStory = z.object({ storyId: z.string(), title: z.string() });

const actResult = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  state: z.object({ storyId: z.string(), status: z.string(), blockKind: z.string() }).nullable(),
  agentId: z.string().nullable(),
  undo: z.object({ token: z.string(), expiresAt: z.string() }).nullable(),
  note: z.string().nullable().optional(),
  confirm: z
    .union([
      z.object({ kind: z.enum(["parallel", "merge", "conflict", "release", "hold"]), message: z.string(), stories: z.array(z.string()) }),
      z.object({ kind: z.literal("cap"), story: confirmStory, fromUsd: z.number(), toUsd: z.number() }),
      z.object({ kind: z.literal("round"), story: confirmStory, findings: z.array(z.string()), round: z.number(), limit: z.number() }),
      z.object({ kind: z.literal("merge"), story: confirmStory, pr: z.number(), headSha: z.string(), ci: z.string(), verify: z.string().nullable() }),
      z.object({ kind: z.literal("conflict"), story: confirmStory, pr: z.number(), branch: z.string(), base: z.string() }),
      z.object({
        kind: z.literal("update"),
        update: z.object({ loaded: z.string().nullable(), branch: z.string().nullable(), clean: z.boolean().nullable(), behind: z.number(), stories: z.array(z.string()), refusal: z.string().nullable() }),
      }),
    ])
    .nullable(),
});

// One control action on a story, from Paseo or the Control Room page: the same dispatcher answers both.
export const controlAct = defineRpc({
  name: "orchestration.control.act",
  input: controlActInput,
  output: actResult,
});

// The Paseo badge: the Control Room URL and two counts. Calling it also arms the loop.
export const controlBadge = defineRpc({
  name: "orchestration.control.badge",
  input: z.object({}),
  output: z.object({
    url: z.string(),
    needsYou: z.number(),
    running: z.number(),
    connected: z.boolean(),
  }),
});

// A card's stable key: repo, initiative, story and kind.
export const cardKey = (story: StoryRef, kind: CardKind) =>
  `${story.repo}\n${story.initiative}\n${story.storyId}\n${kind}`;

// The badge's one line.
export const badgeLabel = (needsYou: number, running: number) =>
  needsYou === 0
    ? "Nothing needs you"
    : `${needsYou} need you · ${running} running → Open Control Room`;

// Coverage view (H8). Times are ISO strings; a null gutter means the line is not code and gets no circle.
export type Gutter = "tested" | "untested" | "half" | null;
export type CoverageLine = {
  n: number;
  text: string;
  gutter: Gutter;
  changed: boolean;
  fn: string | null;
  tests: { id: string; layer: "unit" | "e2e"; last: "passed" | "failed" | "skipped" | null; flaky: boolean }[];
  branches: string | null;
};
export type CoverageFile = { path: string; code: boolean; pct: number | null; untestedChanged: number; lines?: CoverageLine[]; /** The file changed after the map's commit (set by the server). */ stale?: boolean };
export type CoverageView = {
  source: "worktree" | "checkout" | "snapshot";
  granularity: "function" | "block";
  map: { commit: string | null; builtAt: string | null } | null;
  reason: string | null;
  files: CoverageFile[];
};
/** What the coverage resolver answers: a CoverageView whose `source` is null when nothing was read. */
export type CoverageAnswer = Omit<CoverageView, "source"> & { source: CoverageView["source"] | null };
// Coverage page (H9). The server builds this view; the page only draws it.
export type CoverageFilters = { scope: "changed" | "all"; layer: "both" | "unit" | "e2e"; sort: "untested-changed" | "pct" | "path" };
export type CoverageRow = { path: string; group: "code" | "not code"; pct: number | null; tested: number; codeLines: number; untestedChanged: number };
/** The Rerun tests button: `reason` is a failed run's last stderr line, `disabled` says why the button cannot be used. */
export type RerunView = { state: "idle" | "running" | "failed"; reason: string | null; disabled: string | null; exitCode?: number | null };
export type CoveragePageView = {
  state: "loading" | "ready" | "no-map" | "stale" | "corrupt" | "no-code-changes" | "archived";
  header: string;
  /** What the page says for a state other than ready; null when ready. */
  message: string | null;
  /** The granularity note under the header; a function-level map says it cannot show half-tested lines, a block map says how they are counted. */
  note: string | null;
  /** What the map records: the legend's yellow entry and the n/N toggle follow it, before any file is open. */
  granularity: CoverageView["granularity"];
  /** When the map was built (ISO), for the page's "20 min ago". */
  builtAt: string | null;
  filters: CoverageFilters;
  rows: CoverageRow[];
  rerun: RerunView;
};
export type CoverageSnapshot = {
  version: 1;
  storyId: string;
  writtenAt: string;
  headSha: string | null;
  base: string | null;
  /** Absent in snapshots written before block coverage; read as "function". */
  granularity?: CoverageView["granularity"];
  map: { commit: string | null; builtAt: string | null } | null;
  reason: string | null;
  files: CoverageFile[];
  tests: { passed: number; total: number } | null;
  untestedChanged: number;
};
export type CoverageSnapshotSummary = Pick<CoverageSnapshot, "tests" | "untestedChanged" | "reason" | "writtenAt" | "headSha">;

// Activity log (H7). One line per thing you or the loop did, in plain words. `story` is the story id or null.
// A decision line (A2) also has a `kind`, who decided (`by`: you, plugin, policy or a profile name) and a one-line `why`.
export const DECISION_KINDS = ["plan", "review", "second-review", "verify", "scope", "merge", "recover", "advisor", "alert", "cost", "block", "action", "acceptance", "note"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

export type ActivityEntry = {
  at: string;
  who: "you" | "loop";
  text: string;
  story: string | null;
  initiative?: string | null;
  kind?: DecisionKind;
  by?: string;
  why?: string;
};

// Landed (H7). One merged story. `commit`, `files`, `tests`, `untestedChangedLines` are null when unknown, never 0.
export type LandedRow = {
  repo: string;
  initiative: string;
  phaseDir: string;
  id: string;
  title: string;
  pr: number | null;
  mergedAt: string | null;
  commit: string | null;
  files: number | null;
  paths: string[];
  tests: { passed: number; total: number } | null;
  untestedChangedLines: number | null;
  live: "live" | "not-live" | "unknown";
};

// Repo targets (S11). Per metric: the repo's usual value (null under 5 merged stories), the latest story's value (null when
// unknown) and a sustained breach if there is one. Cost is USD, cycle time minutes, the others 0-1.
export type TargetsMetric = { target: number | null; actual: number | null; breach: { since: string; stories: string[]; actuals: number[] } | null };
export type RepoTargetsView = Record<"cost" | "cycleMinutes" | "errorRate" | "stuckRate" | "completion", TargetsMetric>;

// Story page trail (H7): Planned > Implemented > Reviewed > Verified > PR > CI > Merged > Live. No cost anywhere.
export type TrailNode = {
  key: "planned" | "implemented" | "reviewed" | "verified" | "pr" | "ci" | "merged" | "live";
  label: string;
  state: "done" | "current" | "todo" | "failed";
  round: number | null;
  at: string | null;
  detail: string | null;
  /** Summed step time in ms for Planned, Implemented and Reviewed; null when unknown (never 0 for missing). */
  durationMs?: number | null;
  /** The 3 slowest tool calls of the node's steps, longest first; null when no turn row carries `toolMs`. */
  slowTools?: { name: string; ms: number }[] | null;
  /** Providers whose turn rows for the node could not read tool times (non-Claude seats); absent when none. Shown as "not available" when `slowTools` is empty. */
  slowToolsUnavailable?: string[];
};

// Story page (H7). Allow-listed fields only; no cost anywhere. `notFound` stands alone for an unknown id.
export type StoryLink = { id: string; title: string };
export type StoryFileRow = { path: string; added: number | null; removed: number | null; untested: number | null; /** Tested share of code lines (the coverage rule), null for non-code or no coverage. */ pct: number | null };
/** One recorded Verify run on the Story page. No cost. Flaky, groups and coverage are empty/null when the run records none. */
export type StoryVerifyRun = {
  sha: string; trigger: string; at: string; ok: boolean; reason: string | null;
  commands: { cmd: string; exit: number | null; ms: number; tail: string }[];
  outOfScope: string[]; flaky: string[]; groups: { cause: string; tests: string[] }[]; coverage: string | null;
};
export type StoryViewData = {
  header: { id: string; title: string; status: string; phase: string; pr: number | null; step: string | null; round: number | null };
  trail: TrailNode[];
  files: StoryFileRow[];
  lineage: { dependsOn: StoryLink[]; discoveredFrom: StoryLink | null; discovered: StoryLink[] };
  outcome: { reviewRounds: number; fixAttempts: number; failedChecks: string[]; entries: { title: string; lines: string[] }[] };
  card: CardView | null;
  /** The story's Verify runs, newest first. */
  verify: StoryVerifyRun[];
  /** The story's decision lines, newest last. */
  decisions: { at: string; kind: DecisionKind; by: string; text: string; why: string }[];
  /** What needs a look on this story, all time, most urgent first. */
  attention: AttentionItem[];
  /** The story record folder (~/.orchestrator/stories/...) when one was written; null before a merge or give-up. */
  recordPath: string | null;
  // Plain text for Copy trace.
  trace: string;
};
export type StoryView = StoryViewData | { notFound: string };

/** The api/agent-log answer: the log as text, or null with the reason it can't be read. */
export type AgentLogView = { text: string | null; disabled: string | null };
