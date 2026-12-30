// Repo targets (see CONTEXT.md, "Repo targets"): per-story numbers from a merged story's text and its telemetry rows.
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { AlertEvent } from "./alerts";
import { readOutcome } from "../shared/story-outcome";
import { TELEMETRY_FILE, readTelemetry, storyCost, type TelemetryRow } from "./context-telemetry";
import { PHASES_DIR, dirsIn, initiativesDir, readStoryFiles } from "./harness-layout";

// A merged story as the targets read it: where it lives, when it merged and its file text (frontmatter + `## Outcome`).
// `phase` is the phase folder name; absent, the story matches rows of any phase.
export type StoryInput = { initiative: string; id: string; mergedAt: string; text: string; phase?: string };

// One story's five values; each telemetry value is null when the story has no matching rows.
export type StoryMetrics = {
  // USD.
  cost: number | null;
  // Mean over the story's steps of (last row - first row), in minutes.
  cycleMinutes: number | null;
  // `turn.stopped` rows over `turn` + `turn.stopped` rows, 0-1.
  errorRate: number | null;
  // `### Blocked` entries over step runs (distinct agents with a step), 0-1+.
  stuckRate: number | null;
  // At least one Blocked entry; completion is 1 minus the share of stories where this is true.
  neededPerson: boolean;
};

export function storyMetrics(story: StoryInput, rows: TelemetryRow[]): StoryMetrics {
  const mine = rows.filter((row) => row.initiative === story.initiative && row.story === story.id && (story.phase === undefined || typeof row.phase !== "string" || row.phase === story.phase));
  const blocked = readOutcome(story.text).entries.filter((entry) => entry.title.startsWith("Blocked")).length;

  const span = new Map<string, { first: number; last: number }>();
  const runs = new Set<string>();
  for (const row of mine) {
    if (row.step == null) continue;
    runs.add(row.agentId);
    const at = Date.parse(row.at);
    const seen = span.get(row.step);
    if (!seen) span.set(row.step, { first: at, last: at });
    else {
      seen.first = Math.min(seen.first, at);
      seen.last = Math.max(seen.last, at);
    }
  }
  const spans = [...span.values()].map((s) => (s.last - s.first) / 60_000);
  const turns = mine.filter((row) => row.event === "turn" || row.event === "turn.stopped");

  return {
    cost: storyCost(mine, { initiative: story.initiative, story: story.id, phase: story.phase }),
    cycleMinutes: spans.length ? spans.reduce((a, b) => a + b, 0) / spans.length : null,
    errorRate: turns.length ? turns.filter((row) => row.event === "turn.stopped").length / turns.length : null,
    stuckRate: runs.size ? blocked / runs.size : null,
    neededPerson: blocked > 0,
  };
}

// Where targets read a repo's merged stories and the telemetry rows; agent-memory can swap this later.
export type TargetSource = { stories: (repo: string) => StoryInput[]; telemetry: () => Promise<TelemetryRow[]> };

// The default source: every merged story under the repo's `.harness/initiatives`, and the telemetry file.
export function fileSource(telemetryFile?: string): TargetSource {
  return {
    stories(repo) {
      const out: StoryInput[] = [];
      for (const initiative of dirsIn(initiativesDir(repo))) {
        const initiativeDir = join(initiativesDir(repo), initiative);
        for (const phaseDir of dirsIn(join(initiativeDir, PHASES_DIR))) {
          for (const { path, id, meta } of readStoryFiles(join(initiativeDir, PHASES_DIR, phaseDir))) {
            if (meta.status !== "merged") continue;
            out.push({ initiative, id, mergedAt: meta.merged_at ?? "", text: readFileSync(path, "utf8"), phase: phaseDir });
          }
        }
      }
      return out;
    },
    telemetry: () => readTelemetry(telemetryFile),
  };
}

export type MetricKey = "cost" | "cycleMinutes" | "errorRate" | "stuckRate" | "completion";
// A sustained breach: the latest 3+ merged stories each worse than 1.5x the target from the stories before each.
// `since` is the first story of the unbroken run (so a run that goes on keeps its key); `stories` and `actuals` are the latest 3.
export type Breach = { since: string; stories: string[]; actuals: number[] };
// The repo's usual value (null with too few stories), the latest story's value, and any breach.
export type MetricTarget = { target: number | null; actual: number | null; breach: Breach | null };
export type RepoTargets = Record<MetricKey, MetricTarget>;

export const WINDOW = 20;
export const MIN_STORIES = 5;
const BREACH_RUN = 3;
const BREACH_FACTOR = 1.5;

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

type Point = { id: string; value: number };
type Direction = { usual: (window: number[]) => number; worse: (value: number, target: number) => boolean };

// The last 20 values; null target under 5 of them. `usual` turns a window into a target.
function usualOf(values: number[], usual: Direction["usual"]): number | null {
  const window = values.slice(-WINDOW);
  return window.length < MIN_STORIES ? null : usual(window);
}

function metric(points: Point[], { usual, worse }: Direction): MetricTarget {
  const values = points.map((p) => p.value);
  // Walk back from the latest story while each is worse than the target from the stories merged before it.
  let run = 0;
  for (let k = points.length - 1; k >= 0; k--) {
    const target = usualOf(values.slice(0, k), usual);
    if (target === null || !worse(values[k], target)) break;
    run++;
  }
  const latest = points.slice(-BREACH_RUN);
  return {
    target: usualOf(values, usual),
    actual: values.length ? values[values.length - 1] : null,
    breach: run < BREACH_RUN ? null : { since: points[points.length - run].id, stories: latest.map((p) => p.id), actuals: latest.map((p) => p.value) },
  };
}

const lowerIsBetter: Direction = { usual: median, worse: (value, target) => value > target * BREACH_FACTOR };
// Completion's value is 1 (finished without the person) or 0; it is worse only when the story needed the person
// and the repo's usual share that finished is under 1/1.5.
const completion: Direction = {
  usual: (window) => window.reduce((a, b) => a + b, 0) / window.length,
  worse: (value, target) => value === 0 && target < 1 / BREACH_FACTOR,
};

export async function targetsFor(repo: string, source: TargetSource): Promise<RepoTargets> {
  const stories = source
    .stories(repo)
    .filter((story) => story.mergedAt)
    .sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  const rows = await source.telemetry();
  const all = stories.map((story) => ({ id: story.id, m: storyMetrics(story, rows) }));
  const of = (pick: (m: StoryMetrics) => number | null): Point[] =>
    all.flatMap(({ id, m }) => {
      const value = pick(m);
      return value === null ? [] : [{ id, value }];
    });
  return {
    cost: metric(of((m) => m.cost), lowerIsBetter),
    cycleMinutes: metric(of((m) => m.cycleMinutes), lowerIsBetter),
    errorRate: metric(of((m) => m.errorRate), lowerIsBetter),
    stuckRate: metric(of((m) => m.stuckRate), lowerIsBetter),
    completion: metric(of((m) => (m.neededPerson ? 0 : 1)), completion),
  };
}

const LABEL: Record<MetricKey, string> = {
  cost: "cost per story",
  cycleMinutes: "step cycle time",
  errorRate: "step error rate",
  stuckRate: "stuck rate",
  completion: "completion rate",
};
const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
const show = (key: MetricKey, value: number) => (key === "cost" ? `$${value.toFixed(2)}` : key === "cycleMinutes" ? `${+value.toFixed(1)} min` : String(+value.toFixed(3)));

// The Control Room link a breach alert carries: the Landed section on that repo, where each target shows beside its actual.
export const targetsLink = (base: string, repo: string) => `${base}?repo=${encodeURIComponent(repo)}&section=landed`;

// One alert per metric in breach, keyed `<repo>:<metric>:<since>`. The host body carries the link; the ntfy body does not,
// and both name the repo by its basename only.
export function breachEvents(repo: string, targets: RepoTargets, link: string): AlertEvent[] {
  const name = basename(repo);
  const events: AlertEvent[] = [];
  for (const key of Object.keys(LABEL) as MetricKey[]) {
    const { target, breach } = targets[key];
    if (!breach || target === null) continue;
    const head = [
      `${name}: ${LABEL[key]} is off target for 3 stories in a row`,
      `actual ${show(key, breach.actuals[breach.actuals.length - 1])}, target ${show(key, target)}`,
      `Stories: ${breach.stories.join(", ")}`,
    ];
    events.push({
      key: `${repo}:${key}:${breach.since}`,
      title: `Orchestrator: ${name} ${LABEL[key]} off target`,
      story: repo,
      body: [...head, link].join("\n"),
      ntfyBody: [...head, `Control Room: ${name}`].join("\n"),
    });
  }
  return events;
}

// The telemetry file's size and mtime; null when it is missing. A change in either means new rows.
export type TelemetryStat = { size: number; mtimeMs: number } | null;

export async function statTelemetry(file: string = TELEMETRY_FILE): Promise<TelemetryStat> {
  try {
    const { size, mtimeMs } = await stat(file);
    return { size, mtimeMs };
  } catch {
    return null;
  }
}

// Targets per repo, memoised on the merged-story ids plus the telemetry stat so the telemetry file is reread only when
// something changed. Call it each tick: `await targets(repo)` feeds both `breachEvents` and the console read.
export function createRepoTargets({ source, stat = () => statTelemetry() }: { source: TargetSource; stat?: () => Promise<TelemetryStat> }) {
  const memo = new Map<string, { key: string; targets: RepoTargets }>();
  return async function repoTargets(repo: string): Promise<RepoTargets> {
    // Each story's text length and merge time too: a Blocked entry added to a merged story changes its numbers.
    const ids = source.stories(repo).map((story) => `${story.initiative}/${story.id}/${story.mergedAt}/${story.text.length}`).sort();
    const key = JSON.stringify([ids, await stat()]);
    const hit = memo.get(repo);
    if (hit?.key === key) return hit.targets;
    const targets = await targetsFor(repo, source);
    memo.set(repo, { key, targets });
    return targets;
  };
}
