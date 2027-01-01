import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { MIN_TREND_WEEKS, overLine, SC6_LINE } from "./context";
import { MIN_PER_ARM, providerSc, type ProviderSc, type ScCriterion } from "./holdout";
import { vetoItem } from "./veto-list";

// Mirrors `LearningReport` in server/learning-report.ts (the shared module cannot import from server).
export const metricTally = z.object({
  hit: z.number(),
  missed: z.number(),
  none: z.number(),
  worst: z.array(z.object({ id: z.string(), variance: z.number() })),
});

export const settingChange = z.object({
  at: z.string(),
  key: z.string(),
  from: z.unknown(),
  to: z.unknown(),
  why: z.string(),
  state: z.enum(["kept", "rolled back", "rollback", "trial"]),
});

export const promotionNumbers = z.object({
  successShare: z.number(),
  medianCost: z.number().nullable(),
  meanRounds: z.number(),
  count: z.number(),
});

export const promotion = z.object({
  at: z.string(),
  key: z.string(),
  from: z.unknown(),
  to: z.unknown(),
  why: z.string(),
  // The entry is a rollback (the key put back), or the promotion it put back and when.
  rollback: z.literal(true).optional(),
  rolledBack: z.object({ at: z.string(), why: z.string() }).optional(),
  after: promotionNumbers.nullable(),
  before: promotionNumbers.nullable(),
});

export const memoryStatus = z.object({
  off: z.object({ at: z.string(), missed: z.array(z.string()) }).nullable(),
  memoryStories: z.number(),
  holdoutStories: z.number(),
  bar: z.array(z.string()).nullable(),
  progress: z.string().nullable(),
});

const mistakesSide = z.object({ n: z.number(), recurred: z.number() });

export const mistakesStatus = z.object({ shown: mistakesSide, held: mistakesSide, enough: z.boolean() });

export const shift = z.object({ then: z.number().nullable(), now: z.number().nullable() });

export const trendPoint = z.object({
  id: z.string(),
  costUsd: z.number().nullable(),
  reviewRounds: z.number(),
  exploration: z.number().nullable(),
});

export const expectedSide = z.object({ n: z.number(), costUsd: z.number().nullable(), reviewRounds: z.number().nullable() });

export const relatedSide = z.object({ n: z.number(), costUsd: z.number().nullable(), reviewRounds: z.number().nullable(), successShare: z.number().nullable() });

export const routeSide = z.object({ n: z.number(), costRatio: z.number().nullable(), extraRounds: z.number().nullable(), successShare: z.number().nullable() });
export const routeComparison = z.object({ trial: routeSide, usual: routeSide, enough: z.boolean() });

export const seatSide = z.object({ n: z.number(), costUsd: z.number().nullable(), meanRounds: z.number().nullable(), successShare: z.number().nullable() });
export const seatComparison = z.object({ routed: seatSide, usual: seatSide, enough: z.boolean() });

const overheadWeek = z.object({ start: z.string(), spend: z.number().nullable(), wall: z.number().nullable(), failures: z.number(), hasData: z.boolean() });
const overheadTrend = z.object({
  weeks: z.array(overheadWeek),
  direction: z.enum(["down", "up", "flat", "not enough data yet"]),
});

export const learningReport = z.object({
  targets: z.object({ costUsd: metricTally, reviewRounds: metricTally, fixAttempts: metricTally, minutes: metricTally }),
  settings: z.array(settingChange),
  promotions: z.array(promotion),
  memory: memoryStatus,
  mistakes: mistakesStatus,
  corrections: z.array(vetoItem),
  trend: z.object({ points: z.array(trendPoint), costUsd: shift, reviewRounds: shift, exploration: shift }),
  untracked: z.object({ count: z.number(), total: z.number(), all: z.boolean() }),
  expectedResult: z.object({ shown: expectedSide, holdout: expectedSide, enough: z.boolean() }),
  relatedStory: z.object({ shown: relatedSide, held: relatedSide, enough: z.boolean() }),
  routing: z.object({ plan: routeComparison, implement: routeComparison, review: routeComparison, fix: routeComparison }),
  seatRouting: z.object({ ladder: seatComparison, small: seatComparison, r2: seatComparison }),
  sc: z.array(providerSc),
  overhead: overheadTrend,
});

export const repoLearningReport = learningReport.extend({ repo: z.string() });
export type RepoLearningReport = z.infer<typeof repoLearningReport>;

export const learningReportRpc = defineRpc({
  name: "orchestration.memory.learned",
  input: z.object({ repos: z.array(z.string()) }),
  output: z.object({ repos: z.array(repoLearningReport) }),
});

const round = (n: number) => Math.round(n * 100) / 100;

// An SVG path for a sparkline: one point per value, spread evenly across `width`, the highest value at the top.
// No values gives "", and one value or all-equal values give a flat line through the middle.
export function sparkPath(values: number[], width: number, height: number): string {
  if (values.length === 0) return "";
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const points = values.length === 1 ? [{ x: 0, v: values[0] }, { x: width, v: values[0] }] : values.map((v, i) => ({ x: (i / (values.length - 1)) * width, v }));
  return points.map(({ x, v }, i) => `${i === 0 ? "M" : "L"}${round(x)},${round(span === 0 ? height / 2 : height - ((v - min) / span) * height)}`).join(" ");
}

// "Known mistakes: recurred 1/6 shown vs 3/5 held", or how little data there is while either side has under 5 stories.
export const mistakesLine = ({ shown, held, enough }: { shown: { n: number; recurred: number }; held: { n: number; recurred: number }; enough: boolean }) =>
  enough ? `Known mistakes: recurred ${shown.recurred}/${shown.n} shown vs ${held.recurred}/${held.n} held` : `Known mistakes: not enough data (${shown.n} shown, ${held.n} held)`;

type RelatedLineSide = z.infer<typeof relatedSide>;

// "Related story: shown 5 stories, cost $1.50, 0.6 rounds, 40% success; held ...", or how little data there is while either side has under 5 stories.
export function relatedLine({ shown, held, enough }: { shown: RelatedLineSide; held: RelatedLineSide; enough: boolean }): string {
  if (!enough) return `Related story: not enough data yet (${shown.n} shown, ${held.n} held)`;
  const side = (label: string, s: RelatedLineSide) =>
    `${label} ${s.n} stories, cost ${s.costUsd === null ? "none" : `$${s.costUsd.toFixed(2)}`}, ${s.reviewRounds === null ? "none" : round(s.reviewRounds)} rounds, ${s.successShare === null ? "none" : `${Math.round(s.successShare * 100)}%`} success`;
  return `Related story: ${side("shown", shown)}; ${side("held", held)}`;
}

// One line per outcome criterion, then the note on how a human story is told: "SC-1 cost per story: met (memory $0.50 vs holdout $1.00)",
// or how little data there is while the verdict is "not enough data yet".
export function scLines(groups: ProviderSc[]): string[] {
  const money = (v: number | null) => (v === null ? "n/a" : `$${v.toFixed(2)}`);
  const count = (v: number | null) => (v === null ? "n/a" : `${round(v)}`);
  const share = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 100)}%`);
  const many = groups.length > 1;
  const linesFor = (sc: ProviderSc) => {
    const prefix = many ? `${sc.provider}: ` : "";
    const line = (label: string, c: ScCriterion, show: (v: number | null) => string, extra = "") =>
      c.verdict === "not enough data yet"
        ? `${prefix}${label}: not enough data yet (memory ${sc.n.memory}, holdout ${sc.n.holdout} of ${MIN_PER_ARM} each)`
        : `${prefix}${label}: ${c.verdict} (memory ${show(c.memory)} vs holdout ${show(c.holdout)}${extra})`;
    return [
      line("SC-1 cost per story", sc.sc1, money),
      line("SC-2 extra review rounds", sc.sc2, count),
      line("SC-3 success share", sc.sc3, share),
      line("SC-4 no human involvement", sc.sc4, share, `, outside an exception: memory ${sc.sc4.outside.memory}, holdout ${sc.sc4.outside.holdout}`),
    ];
  };
  return [...groups.flatMap(linesFor), "human = a `you` line in the story's decision log; exception = the story also has an alert"];
}

export type SeatRouting = z.infer<typeof learningReport>["seatRouting"];

const SEAT_LEVERS: [keyof SeatRouting, string][] = [
  ["ladder", "cheaper ladder"],
  ["small", "small story"],
  ["r2", "review round 2 step-down"],
];

// One line per factory seat-routing lever: routed stories against usual ones, or how little data there is while either side is under MIN_PER_ARM.
export function seatRoutingLines(seat: SeatRouting): string[] {
  const side = (s: z.infer<typeof seatSide>) =>
    `${s.n} stories, median ${s.costUsd === null ? "n/a" : `$${s.costUsd.toFixed(2)}`}, ${s.meanRounds === null ? "n/a" : round(s.meanRounds)} rounds, ${s.successShare === null ? "n/a" : `${Math.round(s.successShare * 100)}%`} success`;
  return SEAT_LEVERS.map(([key, label]) => {
    const { routed, usual, enough } = seat[key];
    return enough
      ? `Seat routing, ${label}: routed ${side(routed)} vs usual ${side(usual)}`
      : `Seat routing, ${label}: not enough data yet (routed ${routed.n}, usual ${usual.n} of ${MIN_PER_ARM} each)`;
  });
}

type OverheadTrend = z.infer<typeof overheadTrend>;

// One line per week (spend and wall share of the loop's cost, failures, a marker past the SC-6 line), then the direction
// or how few weeks have data.
export function overheadTrendLines(trend: OverheadTrend): string[] {
  const share = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 100)}%`);
  const lines = trend.weeks.map((week) => {
    if (!week.hasData) return `Loop overhead, week of ${week.start}: no data`;
    return `Loop overhead, week of ${week.start}: spend ${share(week.spend)}, wall ${share(week.wall)}, ${week.failures} ${week.failures === 1 ? "failure" : "failures"}${overLine({ spend: week.spend, wall: week.wall }) ? `, over ${Math.round(SC6_LINE * 100)}%` : ""}`;
  });
  const withData = trend.weeks.filter((week) => week.hasData).length;
  lines.push(
    trend.direction === "not enough data yet"
      ? `Loop overhead trend: not enough data yet (${withData} of ${MIN_TREND_WEEKS} weeks)`
      : `Loop overhead is trending ${trend.direction} (${Math.round(SC6_LINE * 100)}% line)`,
  );
  return lines;
}
