// The initiative boards' rules, as data (see client/epic-board.tsx). Kept free of React and the
// Paseo client at runtime (the Theme import is type-only) so they can be tested on their own.

import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import type { ContextStatus } from "../shared/context";
import { phaseLabel, type EpicBoard, type EpicBoardState, type EpicStory } from "../shared/orchestration";
import { boardKey, needsYou } from "../shared/gates";
import type { InitiativeBadge, Segment as StepSegment } from "../shared/story-steps";

export { boardKey };

// Fast while something is moving (a loop runs or a phase is still being planned), slow otherwise:
// every poll reads every initiative in every repo.
export const POLL_MS = 3000;
export const IDLE_POLL_MS = 10_000;

export const lively = (board: EpicBoard) =>
  board.state !== null && (board.state.loop === "on" || board.state.plan?.status !== "agreed");

// Fast until the first read lands.
export const pollDelay = (boards: readonly EpicBoard[] | null) =>
  (boards?.some(lively) ?? true) ? POLL_MS : IDLE_POLL_MS;

// Folds a shown panel or shows a folded one; never mutates the set it was given.
export function toggleFold(folded: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(folded);
  if (!next.delete(key)) next.add(key);
  return next;
}

// Shows a panel whether or not it was folded; never mutates the set it was given.
export function showFold(folded: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(folded);
  next.delete(key);
  return next;
}

export type Selection = { board: string; story: string };

// The selection is kept as keys so it survives a poll; this resolves it against the latest read.
export function findSelected(
  boards: readonly EpicBoard[] | null,
  selected: Selection | null,
): { board: EpicBoard; story: EpicStory } | null {
  if (!selected) return null;
  const board = boards?.find((item) => boardKey(item) === selected.board);
  const story = board?.state?.stories.find((item) => item.id === selected.story);
  return board && story ? { board, story } : null;
}

export type NodeKind = "merged" | "needs-you" | "running" | "ready" | "waiting";

// A node's border and fill, per the legend. Anything past todo that isn't merged or waiting on you
// has an agent on it.
export function nodeKind(story: EpicStory): NodeKind {
  if (story.status === "merged") return "merged";
  if (needsYou(story)) return "needs-you";
  if (story.status === "todo") return story.ready ? "ready" : "waiting";
  return "running";
}

export type EdgeTone = "danger" | "success" | "muted";

// A graph arrow from `dep` into `story`: red when either end failed (the story it feeds is blocked,
// or the dependency holding it up is), green once the dependency merges, muted otherwise.
export function edgeTone(story: EpicStory, dep: EpicStory | undefined): EdgeTone {
  if (story.status === "blocked" || dep?.status === "blocked") return "danger";
  if (dep?.status === "merged") return "success";
  return "muted";
}

// The header's "N/M merged" and its bar; an empty initiative is 0%.
export function mergedProgress(stories: readonly EpicStory[]) {
  const merged = stories.filter((story) => story.status === "merged").length;
  const total = stories.length;
  return { merged, total, pct: total ? Math.round((merged / total) * 100) : 0 };
}

const phaseOf = (state: EpicBoardState) =>
  [state.epic.id ? phaseLabel(state.epic.id) : "", state.epic.title].filter(Boolean).join(": ");

// The header's sub-line: "Phase 1: <title> · local".
export function sectionLine(state: EpicBoardState) {
  return `${phaseOf(state)} · ${state.tracker === "jira" ? "Jira" : "local"}`;
}

// The dashed box of an initiative with no stories: plan it, or its plan is still being written.
export function emptyLine(state: EpicBoardState) {
  return state.plan
    ? "Planning in progress. Stories appear once the plan is locked."
    : "No stories yet. Plan this initiative to break it into stories.";
}

const WORKING = new Set(["planning", "awaiting-approval", "implementing", "reviewing", "pr-open"]);

// The amber note at the top of an open section: what the loop is doing, that Start is ready, or
// that the plan is still open. Null when there is nothing to say (an empty initiative says it in
// its dashed box).
export function sectionNote(state: EpicBoardState): string | null {
  const { stories } = state;
  if (!stories.length) return null;
  const merged = stories.filter((story) => story.status === "merged").length;
  const left = stories.length - merged;
  if (state.loop === "on") {
    const working = stories.filter((story) => WORKING.has(story.status)).length;
    return `Running ${phaseOf(state) || "this phase"}: ${working} in progress · ${merged} merged · ${left - working} waiting. Stop only keeps new work from starting.`;
  }
  if (state.loop === "off" && state.plan?.status === "agreed" && left > 0) {
    return `Planning done. Start runs ${state.initiative || "Initiative"} phase by phase: each ready story gets its own worktree, and the rest follow as their dependencies merge.`;
  }
  if (state.plan && state.plan.status !== "agreed") {
    return 'Planning in progress. Say "lock" in the architecture session when the plan is ready.';
  }
  return null;
}

export type SectionAction = { kind: "stop" | "start" | "plan" | "start-planning"; label: string };

// The header's one obvious next step; everything else lives in the ⋯ menu. busy is the running
// action's key ("loop-stop:", "loop-start:", "plan-open:", "plan-phase:"). Start planning only when
// the initiative has neither stories nor a plan, so it never spawns a second architecture session.
export function sectionAction(state: EpicBoardState, busy: string | null): SectionAction | null {
  const left = state.stories.filter((story) => story.status !== "merged").length;
  const planning = Boolean(state.plan && state.plan.status !== "agreed");
  if (state.loop === "on") return { kind: "stop", label: busy === "loop-stop:" ? "Stopping…" : "Stop" };
  if (state.loop === "off" && left > 0 && !planning)
    return { kind: "start", label: busy === "loop-start:" ? "Starting…" : "Start" };
  if (state.plan) return { kind: "plan", label: busy === "plan-open:" ? "Opening…" : "View plan" };
  if (state.stories.length === 0)
    return { kind: "start-planning", label: busy === "plan-phase:" ? "Starting…" : "Start planning" };
  return null;
}

const RUNNING = new Set(["planning", "implementing", "reviewing", "pr-open", "blocked"]);

// The agents whose context the board asks for: running or blocked stories that have one.
export function contextAgents(stories: readonly EpicStory[]): string[] {
  return stories.filter((story) => RUNNING.has(story.status) && story.agent).map((story) => story.agent);
}

export type NodeContext = { pct: number; level: ContextStatus["reading"]["level"]; act: number; label: string };

// A node's $ bar: how full the context is, and where the red threshold (the "act" marker) sits.
// Null when the reading has no used or max.
export function nodeContext(status: ContextStatus | null): NodeContext | null {
  if (!status) return null;
  const { used, max, level } = status.reading;
  if (used == null || !max) return null;
  const pct = Math.min(100, Math.round((used / max) * 100));
  return { pct, level, act: Math.min(100, Math.round((status.red / max) * 100)), label: `${pct}%` };
}

// Card size and gaps of the dependency graph, in px.
export const W = 184;
export const H = 88;
export const GX = 72;
export const GY = 14;
export const P = 8;

export const STATUS_LABELS: Record<string, string> = {
  todo: "To do",
  planning: "Planning",
  "awaiting-approval": "Awaiting approval",
  implementing: "Implementing",
  reviewing: "Review",
  "pr-open": "PR open",
  merged: "Merged",
  blocked: "Blocked",
};
export const labelOf = (status: string) => STATUS_LABELS[status] ?? status;

export function iconOf(story: EpicStory) {
  if (needsYou(story)) return "AlertCircle";
  if (story.status === "merged") return "CheckCircle";
  if (story.status === "todo") return "Circle";
  return "Loader";
}

export type StoryGroup = { key: string; label: string; stories: EpicStory[] };

// The phone list: what needs you first, then what is running, what is next, and merged work last.
export function statusGroups(stories: EpicStory[]): StoryGroup[] {
  const groups: StoryGroup[] = [
    { key: "you", label: "Needs you", stories: stories.filter(needsYou) },
    {
      key: "progress",
      label: "In progress",
      stories: stories.filter((item) => !needsYou(item) && item.status !== "todo" && item.status !== "merged"),
    },
    {
      key: "next",
      label: "Up next",
      stories: stories.filter((item) => item.status === "todo").sort((a, b) => Number(b.ready) - Number(a.ready)),
    },
    { key: "merged", label: "Merged", stories: stories.filter((item) => item.status === "merged") },
  ];
  return groups.filter((group) => group.stories.length > 0);
}

export type Theme = PluginSurfaceProps["theme"];

export function toneOf(status: string, theme: Theme) {
  const c = theme.colors;
  if (status === "merged" || status === "pr-open") return c.statusSuccess;
  if (status === "blocked") return c.statusDanger;
  if (status === "awaiting-approval") return c.statusWarning;
  if (status === "todo") return c.foregroundMuted;
  return c.accent;
}

// Colours for the board's legend kinds, the step bar's segments, the $ bar's levels and the badge.
// All from theme.colors so light and dark both work.
export function kindTone(kind: NodeKind, theme: Theme) {
  const c = theme.colors;
  if (kind === "merged" || kind === "ready") return c.statusSuccess;
  if (kind === "needs-you") return c.statusWarning;
  if (kind === "running") return c.accent;
  return c.border;
}

export const SEGMENT_STYLES: Record<StepSegment, (theme: Theme) => { backgroundColor: string; opacity?: number }> = {
  done: (theme) => ({ backgroundColor: theme.colors.statusSuccess, opacity: 0.45 }),
  now: (theme) => ({ backgroundColor: theme.colors.statusSuccess }),
  gate: (theme) => ({ backgroundColor: theme.colors.statusWarning }),
  todo: (theme) => ({ backgroundColor: theme.colors.border }),
};

export function levelTone(level: NodeContext["level"], theme: Theme) {
  const c = theme.colors;
  if (level === "red") return c.statusDanger;
  if (level === "amber") return c.statusWarning;
  if (level === "ok") return c.statusSuccess;
  return c.foregroundMuted;
}

export const BADGE_TONES: Record<InitiativeBadge, (theme: Theme) => string> = {
  "Needs plan": (theme) => theme.colors.foregroundMuted,
  Planning: (theme) => theme.colors.statusWarning,
  Done: (theme) => theme.colors.statusSuccess,
  "Needs you": (theme) => theme.colors.statusWarning,
  "In progress": (theme) => theme.colors.accent,
  Ready: (theme) => theme.colors.accent,
};

export const EDGE_COLORS: Record<EdgeTone, (theme: Theme) => string> = {
  danger: (theme) => theme.colors.statusDanger,
  success: (theme) => theme.colors.statusSuccess,
  muted: (theme) => theme.colors.foregroundMuted,
};

// Columns are dependency depth. Within a column, stories sit near the stories they depend on
// (mean row of their dependencies), which keeps arrows short and mostly uncrossed.
export function layout(stories: EpicStory[]) {
  const byId = new Map(stories.map((story) => [story.id, story]));
  const depth = new Map<string, number>();
  const depthOf = (id: string, seen = new Set<string>()): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return 0;
    seen.add(id);
    const deps = (byId.get(id)?.dependsOn ?? []).filter((dep) => byId.has(dep));
    const value = deps.length ? 1 + Math.max(...deps.map((dep) => depthOf(dep, seen))) : 0;
    depth.set(id, value);
    return value;
  };
  const cols: EpicStory[][] = [];
  for (const story of stories) {
    const at = depthOf(story.id);
    let col = cols[at];
    if (col == null) {
      col = [];
      cols[at] = col;
    }
    col.push(story);
  }
  const row = new Map<string, number>();
  cols.forEach((col, ci) => {
    if (ci > 0) {
      const key = (story: EpicStory) => {
        const rows = story.dependsOn.map((dep) => row.get(dep)).filter((r): r is number => r !== undefined);
        return rows.length ? rows.reduce((a, b) => a + b, 0) / rows.length : Number.POSITIVE_INFINITY;
      };
      col.sort((a, b) => key(a) - key(b));
    }
    col.forEach((story, ri) => { row.set(story.id, ri); });
  });
  return { byId, cols, depth, row };
}

export type Segment = { x: number; y: number; w: number; h: number; color: string; hot: boolean; failed: boolean };
export type Arrow = { x: number; y: number; color: string };

// Elbow arrows built from plain views (no SVG in plugins): out of the dependency, down its
// own channel in the gap, into the story. An arrow that skips a column runs along the gap
// between rows so it never crosses a card.
export function edgesFor(stories: EpicStory[], selected: string | null, theme: Theme) {
  const { byId, cols, depth, row } = layout(stories);
  const pos = new Map<string, { x: number; y: number }>();
  cols.forEach((col, ci) => { col.forEach((story, ri) => { pos.set(story.id, { x: P + ci * (W + GX), y: P + ri * (H + GY) }); }); });
  const maxRows = Math.max(1, ...cols.map((col) => col.length));
  const segments: Segment[] = [];
  const arrows: Arrow[] = [];
  const line = (x1: number, y1: number, x2: number, y2: number, color: string, hot: boolean, failed = false) => {
    const t = hot || failed ? 2 : 1.5;
    segments.push({
      x: Math.min(x1, x2) - (x1 === x2 ? t / 2 : 0),
      y: Math.min(y1, y2) - (y1 === y2 ? t / 2 : 0),
      w: x1 === x2 ? t : Math.abs(x2 - x1) + (y1 === y2 ? 0 : t),
      h: y1 === y2 ? t : Math.abs(y2 - y1) + t,
      color,
      hot,
      failed,
    });
  };
  for (const story of stories) {
    const b = pos.get(story.id);
    if (!b) continue;
    for (const dep of story.dependsOn) {
      const a = pos.get(dep);
      if (!a) continue;
      const hot = selected === story.id || selected === dep;
      const tone = edgeTone(story, byId.get(dep));
      const failed = tone === "danger";
      const color = hot ? theme.colors.accent : EDGE_COLORS[tone](theme);
      const lane = (row.get(dep) ?? 0) % 4;
      const x1 = a.x + W;
      const y1 = a.y + H / 2;
      const x2 = b.x - 6;
      const y2 = b.y + H / 2;
      const out = x1 + 14 + lane * 12;
      const span = (depth.get(story.id) ?? 0) - (depth.get(dep) ?? 0);
      if (span <= 1) {
        line(x1, y1, out, y1, color, hot, failed);
        line(out, y1, out, y2, color, hot, failed);
        line(out, y2, x2, y2, color, hot, failed);
      } else {
        // Nearest horizontal gap between rows to halfway, then across to the gap before the story.
        const mid = (y1 + y2) / 2;
        let gapY = P - GY / 2;
        for (let r = 0; r <= maxRows; r += 1) {
          const y = P + r * (H + GY) - GY / 2;
          if (Math.abs(y - mid) < Math.abs(gapY - mid)) gapY = y;
        }
        const inX = b.x - 14 - lane * 12;
        line(x1, y1, out, y1, color, hot, failed);
        line(out, y1, out, gapY, color, hot, failed);
        line(out, gapY, inX, gapY, color, hot, failed);
        line(inX, gapY, inX, y2, color, hot, failed);
        line(inX, y2, x2, y2, color, hot, failed);
      }
      arrows.push({ x: x2, y: y2, color });
    }
  }
  const width = P * 2 + cols.length * W + Math.max(0, cols.length - 1) * GX;
  const height = P * 2 + maxRows * (H + GY) - GY;
  // Failed, then highlighted arrows draw last so they sit on top of shared channels.
  const rank = (seg: Segment) => (seg.hot ? 2 : seg.failed ? 1 : 0);
  segments.sort((s1, s2) => rank(s1) - rank(s2));
  return { cols, pos, segments, arrows, width, height };
}
