// Learning report (see CONTEXT.md, "Learning report"): a read-only account of what the loop learned, built from a repo's files.
import type { ActivityEntry } from "../shared/control-room";
import type { MemoryOff, ProviderSc } from "../shared/holdout";
import type { VetoItem } from "../shared/veto-list";
import type { TelemetryRow } from "./context-telemetry";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { activityFile, readActivity } from "./activity-log";
import { initiativesDir } from "./harness-layout";
import { overheadTrend, type OverheadTrend } from "./loop-overhead";
import { armComparison, MIN_PER_ARM, passBar, readMemoryOff, scByProvider, storyTokens } from "./holdout";
import { PROFILE_STEPS, type ProfileStep } from "../shared/initiative-loop";
import { MIN_TRIALS, outcomeOf, parseRouteRecord } from "./model-routing";
import { readOutcome } from "../shared/story-outcome";
import { parseFrontmatter } from "./plan-render";
import { median, MIN_TARGET_STORIES, type StoryInput, type TargetSource } from "./repo-targets";
import { storyActuals, type StoryNumbers } from "./story-targets";
import { baselineOf, readTuner, windowStories, type Baseline, type TunerState } from "./tuner";
import { TUNING_FILE, tuningHistory, type TuningHistoryEntry } from "./tuning";
import { readVetoList } from "./veto-list";

export type TargetMetric = keyof StoryNumbers;

// Per metric: stories on target (variance <= 1), over it (> 1) and without a target, and the worst misses.
export type MetricTally = { hit: number; missed: number; none: number; worst: { id: string; variance: number }[] };

// Merged stories with no `expected`/`variance` key came through factory or pipeline merges (outside the initiative loop), which run no targets, tuner or routing.
export type Untracked = { count: number; total: number; all: boolean };

// One tuner change: `trial` while it is the open trial, `rolled back` when a later change on the same key reversed it,
// `rollback` for that reversing change itself, else `kept`.
export type SettingState = "kept" | "rolled back" | "rollback" | "trial";
export type SettingChange = { at: string; key: string; from: unknown; to: unknown; why: string; state: SettingState };

// The numbers of a window of non-holdout stories, with how many stories that was.
export type PromotionNumbers = Baseline & { count: number };

// A `profile.<step>` or `profileHighRisk.<step>` change: the stories merged after it against the same number before it.
// `after` is null until a story has merged since; `before` is null when none merged before. `rollback` marks the entry that put
// the key back; `rolledBack` is on the promotion it undid, with when and why.
export type Promotion = { at: string; key: string; from: unknown; to: unknown; why: string; rollback?: true; rolledBack?: { at: string; why: string }; after: PromotionNumbers | null; before: PromotionNumbers | null };

// Memory status: the off record (when and which lines were missed), the merged stories per arm (holdout counted), and the
// pass bar: its missed lines once both arms have MIN_PER_ARM stories, else `bar` is null and `progress` reads "n of 12 each".
export type MemoryStatus = {
  off: { at: string; missed: string[] } | null;
  memoryStories: number;
  holdoutStories: number;
  bar: string[] | null;
  progress: string | null;
};

// One trend metric as the median of the older half of the window and of the newer half; null when a half has no value.
export type Shift = { then: number | null; now: number | null };
export type TrendPoint = { id: string; costUsd: number | null; reviewRounds: number; exploration: number | null };
export type Trend = { points: TrendPoint[]; costUsd: Shift; reviewRounds: Shift; exploration: Shift };

// Known mistakes: merged stories shown corrections (`loaded_corrections`) vs held them back (`held_corrections`), each with how
// many recurred (`recurred_corrections`); `enough` once both sides have MIN_MISTAKES stories.
export type MistakesSide = { n: number; recurred: number };
export type MistakesStatus = { shown: MistakesSide; held: MistakesSide; enough: boolean };

// One side of the expected-result comparison: merged stories with a variance, and the median variance of cost and review rounds (null when none has one).
export type ExpectedSide = { n: number; costUsd: number | null; reviewRounds: number | null };
// Stories that saw the `## Expected result` section against holdout stories; `enough` is false while either side has under MIN_TARGET_STORIES.
export type ExpectedComparison = { shown: ExpectedSide; holdout: ExpectedSide; enough: boolean };

// One side of the related-story comparison: merged stories, their median cost, mean review rounds, and the share that merged with no review round and no fix attempt (null when none).
export type RelatedSide = { n: number; costUsd: number | null; reviewRounds: number | null; successShare: number | null };
// Stories shown the previous related story (`related_shown: true`) against those it was held from (`false`); `enough` is false while either side has under MIN_TARGET_STORIES.
export type RelatedComparison = { shown: RelatedSide; held: RelatedSide; enough: boolean };

// One side of the routing comparison: merged stories, their median cost ratio (`variance.costUsd`), mean review rounds plus fix attempts, and the share that merged clean (null when none).
export type RouteSide = { n: number; costRatio: number | null; extraRounds: number | null; successShare: number | null };
// Per step, the stories that ran a route trial against the usual stories; `enough` is false while the step has under MIN_TRIALS trials.
export type RouteComparison = { trial: RouteSide; usual: RouteSide; enough: boolean };

// One side of a factory seat-routing comparison: merged stories, median cost USD (`storyActuals` over telemetry rows, as SC-1 does, because factory stories carry no `variance`), mean review rounds and the share that merged clean.
export type SeatSide = { n: number; costUsd: number | null; meanRounds: number | null; successShare: number | null };
// Routed stories against usual ones (no seat-routing marker, not holdout); `enough` is false while either side has under MIN_PER_ARM stories.
export type SeatComparison = { routed: SeatSide; usual: SeatSide; enough: boolean };
export type SeatRouting = { ladder: SeatComparison; small: SeatComparison; r2: SeatComparison };

export type LearningReport = {
  targets: Record<TargetMetric, MetricTally>;
  settings: SettingChange[];
  promotions: Promotion[];
  memory: MemoryStatus;
  mistakes: MistakesStatus;
  corrections: VetoItem[];
  trend: Trend;
  untracked: Untracked;
  expectedResult: ExpectedComparison;
  relatedStory: RelatedComparison;
  routing: Record<ProfileStep, RouteComparison>;
  seatRouting: SeatRouting;
  sc: ProviderSc[];
  overhead: OverheadTrend;
};

// What the builder reads. Later cycles add settings, promotions, memory, corrections and trend here.
export type LearningInput = {
  // The UTC date (YYYY-MM-DD) the overhead trend ends on; defaults to the current date.
  today?: string;
  // Merged stories of the repo.
  stories: StoryInput[];
  // The initiative whose targets to count; null counts the whole repo.
  initiative: string | null;
  // The parsed `tuning.json` (`{ settings: { [key]: { history } } }`), as read; anything else counts as no settings.
  tuning?: unknown;
  // The tuner state (`readTuner`); empty when absent.
  tuner?: TunerState;
  // Telemetry rows, for story costs.
  rows?: TelemetryRow[];
  // The memory-off record (`readMemoryOff`); null or absent when memory is on.
  off?: MemoryOff | null;
  // The repo's veto-list items (`readVetoList`).
  veto?: VetoItem[];
  // The repo's activity lines (`readActivity`), for the no-human share; each carries its `initiative`.
  activity?: ActivityEntry[];
};

const WORST = 3;

// A story's `variance` frontmatter, or an empty object when it is missing, `null` or not JSON.
function varianceOf(story: StoryInput): Partial<Record<TargetMetric, number | null>> {
  try {
    const value = JSON.parse(parseFrontmatter(story.text).meta.variance ?? "null");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function targetsOf(stories: StoryInput[]): Record<TargetMetric, MetricTally> {
  const variances = stories.map((story) => ({ id: story.id, variance: varianceOf(story) }));
  const tally = (metric: TargetMetric): MetricTally => {
    const values = variances.map((v) => ({ id: v.id, variance: v.variance[metric] }));
    const given = values.filter((v): v is { id: string; variance: number } => typeof v.variance === "number");
    const missed = given.filter((v) => v.variance > 1);
    return {
      hit: given.length - missed.length,
      missed: missed.length,
      none: values.length - given.length,
      worst: missed.sort((a, b) => b.variance - a.variance).slice(0, WORST),
    };
  };
  return { costUsd: tally("costUsd"), reviewRounds: tally("reviewRounds"), fixAttempts: tally("fixAttempts"), minutes: tally("minutes") };
}

function expectedComparisonOf(stories: StoryInput[]): ExpectedComparison {
  const side = (list: StoryInput[]): ExpectedSide => {
    // A null or missing `variance` has no keys, so it adds nothing to n.
    const variances = list.map(varianceOf).filter((v) => Object.keys(v).length > 0);
    const usual = (metric: TargetMetric) => {
      const values = variances.flatMap((v) => (typeof v[metric] === "number" ? [v[metric]] : []));
      return values.length ? median(values) : null;
    };
    return { n: variances.length, costUsd: usual("costUsd"), reviewRounds: usual("reviewRounds") };
  };
  const meta = (story: StoryInput) => parseFrontmatter(story.text).meta;
  const shown = side(stories.filter((story) => meta(story).expected_shown === "true"));
  const holdout = side(stories.filter((story) => meta(story).memory_arm === "holdout"));
  return { shown, holdout, enough: shown.n >= MIN_TARGET_STORIES && holdout.n >= MIN_TARGET_STORIES };
}

function relatedStoryOf(stories: StoryInput[], rows: TelemetryRow[]): RelatedComparison {
  const side = (list: StoryInput[]): RelatedSide => {
    const outcomes = list.map((story) => readOutcome(story.text));
    const costs = list.flatMap((story) => {
      const cost = storyActuals(story, rows).costUsd;
      return cost === null ? [] : [cost];
    });
    return {
      n: list.length,
      costUsd: costs.length ? median(costs) : null,
      reviewRounds: list.length ? outcomes.reduce((sum, o) => sum + o.reviewRounds, 0) / list.length : null,
      successShare: list.length ? outcomes.filter((o) => o.reviewRounds === 0 && o.fixAttempts === 0).length / list.length : null,
    };
  };
  const stamped = (value: string) => stories.filter((story) => parseFrontmatter(story.text).meta.related_shown === value);
  const shown = side(stamped("true"));
  const held = side(stamped("false"));
  return { shown, held, enough: shown.n >= MIN_TARGET_STORIES && held.n >= MIN_TARGET_STORIES };
}

// Trial stories per step against every merged non-trial, non-holdout story. Holdout stories never trial, so they leave both sides.
function routingOf(stories: StoryInput[]): Record<ProfileStep, RouteComparison> {
  const merged = stories.map((story) => ({ story, meta: parseFrontmatter(story.text).meta as Record<string, string> }));
  const side = (list: typeof merged): RouteSide => {
    const outcomes = list.map(({ story, meta }) => outcomeOf(story, meta));
    const costs = outcomes.flatMap((o) => (o.costRatio === null ? [] : [o.costRatio]));
    const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
    return {
      n: list.length,
      costRatio: costs.length ? median(costs) : null,
      extraRounds: list.length ? mean(outcomes.map((o) => o.extraRounds)) : null,
      successShare: list.length ? outcomes.filter((o) => o.success).length / list.length : null,
    };
  };
  const usual = side(merged.filter(({ meta }) => !parseRouteRecord(meta.route_trial) && meta.memory_arm !== "holdout"));
  return Object.fromEntries(
    PROFILE_STEPS.map((step) => {
      const trial = side(merged.filter(({ meta }) => parseRouteRecord(meta.route_trial)?.step === step));
      return [step, { trial, usual, enough: trial.n >= MIN_TRIALS }];
    }),
  ) as Record<ProfileStep, RouteComparison>;
}

// The three factory seat-routing levers, each marked on the story's frontmatter by the launcher: `route_trial` (ladder), `seat_route_small`, `seat_route_r2`.
// Only stories the launcher marked `route_kind: factory-seat` count, so the loop's own `route_trial` stories stay out of both sides.
const SEAT_MARKS: Record<keyof SeatRouting, (meta: Record<string, string>) => boolean> = {
  ladder: (meta) => parseRouteRecord(meta.route_trial) !== null,
  small: (meta) => Boolean(meta.seat_route_small),
  r2: (meta) => Boolean(meta.seat_route_r2),
};

function seatRoutingOf(stories: StoryInput[], rows: TelemetryRow[]): SeatRouting {
  const merged = stories
    .map((story) => ({ story, meta: parseFrontmatter(story.text).meta as Record<string, string> }))
    .filter(({ meta }) => meta.route_kind === "factory-seat" && meta.memory_arm !== "holdout")
    .map((item) => ({ ...item, actuals: storyActuals(item.story, rows) }));
  const side = (list: typeof merged): SeatSide => {
    const costs = list.flatMap(({ actuals }) => (actuals.costUsd === null ? [] : [actuals.costUsd]));
    const rounds = list.map(({ actuals }) => actuals.reviewRounds ?? 0);
    return {
      n: list.length,
      costUsd: costs.length ? median(costs) : null,
      meanRounds: list.length ? rounds.reduce((a, b) => a + b, 0) / list.length : null,
      successShare: list.length ? list.filter(({ story, meta }) => outcomeOf(story, meta).success).length / list.length : null,
    };
  };
  const marks = Object.values(SEAT_MARKS);
  const usual = side(merged.filter(({ meta }) => !marks.some((marked) => marked(meta))));
  const compare = (marked: (meta: Record<string, string>) => boolean): SeatComparison => {
    const routed = side(merged.filter(({ meta }) => marked(meta)));
    return { routed, usual, enough: routed.n >= MIN_PER_ARM && usual.n >= MIN_PER_ARM };
  };
  return { ladder: compare(SEAT_MARKS.ladder), small: compare(SEAT_MARKS.small), r2: compare(SEAT_MARKS.r2) };
}

const isPromotion = (key: string) => /^profile(HighRisk)?\./.test(key);

// The state comes from the history itself: the tuner stamps a rollback's block with the revert's own time, and a block is
// pruned after a while, so `blocked` is only a hint for a revert whose start is not in the history.
function settingsOf(history: TuningHistoryEntry[], tuner: TunerState): SettingChange[] {
  const changes = history.filter((h) => !isPromotion(h.key)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const reverses = (later: TuningHistoryEntry, earlier: TuningHistoryEntry) => later.key === earlier.key && Object.is(later.to, earlier.from) && Object.is(later.from, earlier.to);
  const stateOf = (h: TuningHistoryEntry, i: number): SettingState => {
    if (tuner.trial?.key === h.key && tuner.trial.at === h.at) return "trial";
    const earlier = changes.slice(0, i).reverse().find((e) => e.key === h.key);
    if ((earlier && reverses(h, earlier)) || tuner.blocked.some((b) => b.key === h.key && b.at === h.at)) return "rollback";
    const later = changes.slice(i + 1).find((e) => e.key === h.key);
    return later && reverses(later, h) ? "rolled back" : "kept";
  };
  return changes.map((h, i) => ({ ...h, state: stateOf(h, i) })).reverse();
}

function promotionsOf(history: TuningHistoryEntry[], stories: StoryInput[], rows: TelemetryRow[]): Promotion[] {
  const window = windowStories(stories);
  const numbers = (list: StoryInput[]): PromotionNumbers | null => (list.length ? { count: list.length, ...baselineOf(list, rows) } : null);
  return history
    .filter((h) => isPromotion(h.key))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((h) => {
      const after = window.filter((s) => Date.parse(s.mergedAt) > Date.parse(h.at));
      const before = window.filter((s) => Date.parse(s.mergedAt) <= Date.parse(h.at));
      // The promotion's rollback is the key's next rollback entry away from the promoted profile.
      const undone = history.filter((r) => r.rollback && r.key === h.key && r.from === h.to && Date.parse(r.at) > Date.parse(h.at)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
      // The same number of stories as after, the ones merged last before the change.
      return { ...h, ...(undone && !h.rollback ? { rolledBack: { at: undone.at, why: undone.why } } : {}), after: numbers(after), before: numbers(after.length ? before.slice(-after.length) : []) };
    });
}

const CORRECTIONS = 5;

const TREND = 50;

function memoryOf(stories: StoryInput[], rows: TelemetryRow[], off: MemoryOff | null): MemoryStatus {
  const pair = armComparison(stories, rows);
  const ready = pair.memory.n >= MIN_PER_ARM && pair.holdout.n >= MIN_PER_ARM;
  return {
    off: off ? { at: off.at, missed: off.missed } : null,
    memoryStories: pair.memory.n,
    holdoutStories: pair.holdout.n,
    bar: ready ? passBar(pair) : null,
    progress: ready ? null : `${Math.min(pair.memory.n, pair.holdout.n)} of ${MIN_PER_ARM} each`,
  };
}

const MIN_MISTAKES = 5;

function mistakesOf(stories: StoryInput[]): MistakesStatus {
  const metas = stories.map((story) => parseFrontmatter(story.text).meta);
  const side = (field: string): MistakesSide => {
    const have = metas.filter((meta) => (meta[field] ?? "").trim() !== "");
    return { n: have.length, recurred: have.filter((meta) => (meta.recurred_corrections ?? "").trim() !== "").length };
  };
  const shown = side("loaded_corrections");
  const held = side("held_corrections");
  return { shown, held, enough: shown.n >= MIN_MISTAKES && held.n >= MIN_MISTAKES };
}

// Only corrections the loop acted on (activated, promoted); a model rewrite is not one. Newest first.
function correctionsOf(veto: VetoItem[]): VetoItem[] {
  return veto
    .filter((item) => item.kind === "activated" || item.kind === "promoted")
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, CORRECTIONS);
}

function trendOf(stories: StoryInput[], rows: TelemetryRow[]): Trend {
  const last = stories
    .filter((story) => Number.isFinite(Date.parse(story.mergedAt)))
    .sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt))
    .slice(-TREND);
  const points = last.map((story) => {
    const actuals = storyActuals(story, rows);
    return { id: story.id, costUsd: actuals.costUsd, reviewRounds: actuals.reviewRounds ?? 0, exploration: storyTokens(story, rows).exploration };
  });
  const half = points.length >> 1;
  const shift = (pick: (p: TrendPoint) => number | null): Shift => {
    const usual = (part: TrendPoint[]) => {
      const values = part.map(pick).filter((v): v is number => v !== null);
      return values.length ? median(values) : null;
    };
    return { then: usual(points.slice(0, half)), now: usual(points.slice(points.length - half)) };
  };
  return { points, costUsd: shift((p) => p.costUsd), reviewRounds: shift((p) => p.reviewRounds), exploration: shift((p) => p.exploration) };
}

export function learningReport(input: LearningInput): LearningReport {
  const mine = input.stories.filter((story) => input.initiative === null || story.initiative === input.initiative);
  const history = tuningHistory(input.tuning);
  const tuner = input.tuner ?? { trial: null, blocked: [], lastAt: null };
  const recorded = (story: StoryInput) => {
    const meta = parseFrontmatter(story.text).meta;
    return "expected" in meta || "variance" in meta;
  };
  // Untracked stories carry no variance, so leaving them out of the tally keeps them from showing as "no target" zeros.
  const untracked = mine.filter((story) => !recorded(story)).length;
  return {
    targets: targetsOf(mine.filter(recorded)),
    settings: settingsOf(history, tuner),
    promotions: promotionsOf(history, input.stories, input.rows ?? []),
    memory: memoryOf(input.stories, input.rows ?? [], input.off ?? null),
    mistakes: mistakesOf(input.stories),
    corrections: correctionsOf(input.veto ?? []),
    trend: trendOf(input.stories, input.rows ?? []),
    expectedResult: expectedComparisonOf(mine),
    relatedStory: relatedStoryOf(mine, input.rows ?? []),
    routing: routingOf(mine),
    seatRouting: seatRoutingOf(mine, input.rows ?? []),
    sc: scByProvider(input.stories, input.rows ?? [], input.activity ?? []),
    overhead: overheadTrend(input.rows ?? [], input.today ?? new Date().toISOString().slice(0, 10)),
    untracked: { count: untracked, total: mine.length, all: mine.length > 0 && untracked === mine.length },
  };
}

// Reads the repo's files and builds the report. A file or source that fails to read leaves only its own part empty; never throws.
export async function readLearningReport(root: string, initiative: string | null, source: TargetSource, today: string): Promise<LearningReport> {
  const attempt = async <T>(read: () => T | Promise<T>, empty: T): Promise<T> => {
    try {
      return await read();
    } catch {
      return empty;
    }
  };
  const stories = await attempt(() => source.stories(root), []);
  // Each initiative with a merged story has an activity file; its lines are stamped with the initiative when they lack one.
  const activity = (
    await Promise.all(
      [...new Set(stories.map((story) => story.initiative))].map((name) =>
        attempt(() => readActivity([activityFile(join(initiativesDir(root), name))]).map((entry) => ({ ...entry, initiative: entry.initiative ?? name })), []),
      ),
    )
  ).flat();
  return learningReport({
    today,
    stories,
    activity,
    initiative,
    tuning: await attempt(() => JSON.parse(readFileSync(join(root, TUNING_FILE), "utf8")), undefined),
    tuner: await attempt(() => readTuner(root), undefined),
    rows: await attempt(() => source.telemetry(), []),
    off: await attempt(() => readMemoryOff(root), null),
    veto: await attempt(() => readVetoList([root], today), []),
  });
}
