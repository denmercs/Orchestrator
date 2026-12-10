import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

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
] as const;
export type ActionName = (typeof CONTROL_ACTIONS)[number];

const CONFIRM_KINDS = ["cap", "round", "parallel", "merge", "conflict", "update", "release", "hold"] as const;
export type ConfirmKind = (typeof CONFIRM_KINDS)[number];

export type StoryRef = { repo: string; initiative: string; storyId: string };
export type StepName = "plan" | "implement" | "review" | "pr" | "merge";

export type ButtonView = {
  // read-findings and leave-blocked are client-side: the page toggles or dismisses without posting.
  action: ActionName | "open-pr" | "open-story" | "view-log" | "pause-story" | "read-findings" | "leave-blocked";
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
};

export type LiveView = {
  state: "live" | "behind" | "unknown";
  loaded: string | null;
  behind: number;
  notLive: string[];
  reason: string | null;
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
  live: LiveView | null;
  autoConfirm: { cap: boolean; round: boolean; parallel: boolean };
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
  // With `error: "confirm"`: what the person must confirm before the action runs; otherwise null.
  confirm: ConfirmView | null;
};

// What a confirm asks the person: a message with the stories it affects (hold, release, parallel...), a cap raise (dollars), or one more review round.
export type ConfirmStory = { storyId: string; title: string };
export type ConfirmView =
  | { kind: Exclude<ConfirmKind, "cap" | "round">; message: string; stories: string[] }
  | { kind: "cap"; story: ConfirmStory; fromUsd: number; toUsd: number }
  | { kind: "round"; story: ConfirmStory; findings: string[]; round: number; limit: number }
  | { kind: "merge"; story: ConfirmStory; pr: number; headSha: string; ci: string }
  | { kind: "conflict"; story: ConfirmStory; pr: number; branch: string; base: string };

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

export const controlActInput = z.discriminatedUnion("action", [...storyActions, setAutoConfirmInput]);

const confirmStory = z.object({ storyId: z.string(), title: z.string() });

const actResult = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  state: z.object({ storyId: z.string(), status: z.string(), blockKind: z.string() }).nullable(),
  agentId: z.string().nullable(),
  undo: z.object({ token: z.string(), expiresAt: z.string() }).nullable(),
  confirm: z
    .union([
      z.object({ kind: z.enum(["parallel", "merge", "conflict", "update", "release", "hold"]), message: z.string(), stories: z.array(z.string()) }),
      z.object({ kind: z.literal("cap"), story: confirmStory, fromUsd: z.number(), toUsd: z.number() }),
      z.object({ kind: z.literal("round"), story: confirmStory, findings: z.array(z.string()), round: z.number(), limit: z.number() }),
      z.object({ kind: z.literal("merge"), story: confirmStory, pr: z.number(), headSha: z.string(), ci: z.string() }),
      z.object({ kind: z.literal("conflict"), story: confirmStory, pr: z.number(), branch: z.string(), base: z.string() }),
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
export type CoverageFile = { path: string; code: boolean; pct: number | null; untestedChanged: number; lines?: CoverageLine[] };
export type CoverageView = {
  source: "worktree" | "checkout" | "snapshot";
  granularity: "function" | "block";
  map: { commit: string | null; builtAt: string | null } | null;
  reason: string | null;
  files: CoverageFile[];
};
export type CoverageSnapshot = {
  version: 1;
  storyId: string;
  writtenAt: string;
  headSha: string | null;
  base: string | null;
  map: { commit: string | null; builtAt: string | null } | null;
  reason: string | null;
  files: CoverageFile[];
  tests: { passed: number; total: number } | null;
  untestedChanged: number;
};
export type CoverageSnapshotSummary = Pick<CoverageSnapshot, "tests" | "untestedChanged" | "reason" | "writtenAt" | "headSha">;
