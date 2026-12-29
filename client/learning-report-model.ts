import { type RepoLearningReport, sparkPath } from "../shared/learning-report";

const share = (value: number) => `${Math.round(value * 100)}%`;
const num = (value: number) => String(Number(value.toFixed(2)));
const dollars = (value: number) => `$${num(value)}`;

// "$4 → $2"; a side with no value shows a dash.
const shift = (then: number | null, now: number | null, format: (value: number) => string) =>
  `${then === null ? "—" : format(then)} → ${now === null ? "—" : format(now)}`;

// What one repo's block shows: each promotion with its date and the numbers since, the memory status line, and the
// trend then → now with the cost values behind a sparkline. Read-only: rows carry text and numbers, no actions.
// A repo with nothing to show (no promotion, no armed stories, no off record, no trend) is left out.
export function learningRows(reports: RepoLearningReport[]) {
  return reports
    .filter(({ promotions, memory, trend }) => promotions.length > 0 || memory.off !== null || memory.memoryStories + memory.holdoutStories > 0 || trend.points.length > 0)
    .map(({ repo, promotions, memory, trend }) => ({
      repo,
      promotions: promotions.map(({ at, key, from, to, after }) => {
        const since = after ? `since: ${share(after.successShare)} success, ${after.medianCost === null ? "—" : dollars(after.medianCost)} median cost, ${num(after.meanRounds)} rounds (${after.count} stories)` : "no story merged since";
        return `${at.slice(0, 10)} ${key} ${String(from)} → ${String(to)}; ${since}`;
      }),
      memory: memory.off
        ? `Memory off since ${memory.off.at.slice(0, 10)}`
        : `Memory ${memory.memoryStories} stories, holdout ${memory.holdoutStories}${memory.progress ? ` (${memory.progress})` : ""}`,
      trend: [
        { label: "Cost", shift: shift(trend.costUsd.then, trend.costUsd.now, dollars) },
        { label: "Review rounds", shift: shift(trend.reviewRounds.then, trend.reviewRounds.now, num) },
        { label: "Exploration", shift: shift(trend.exploration.then, trend.exploration.now, num) },
      ],
      spark: sparkPath(trend.points.flatMap((point) => (point.costUsd === null ? [] : [point.costUsd])), 80, 20),
    }));
}
