import { type RepoLearningReport, sparkPath } from "../shared/learning-report";

const share = (value: number) => `${Math.round(value * 100)}%`;
const num = (value: number) => String(Number(value.toFixed(2)));
const dollars = (value: number) => `$${num(value)}`;

// "$4 → $2"; a side with no value shows a dash.
const shift = (then: number | null, now: number | null, format: (value: number) => string) =>
  `${then === null ? "—" : format(then)} → ${now === null ? "—" : format(now)}`;

const OUTSIDE = "Every merged story came through factory or pipeline merges, which don't record targets, tune settings or route models.";
const TARGET_LABEL = { costUsd: "cost", reviewRounds: "review rounds", fixAttempts: "fix attempts", minutes: "minutes" } as const;
const shown = (value: unknown) => (typeof value === "string" ? value : (JSON.stringify(value) ?? "none"));

// "Known mistakes: recurred 1/6 shown vs 3/5 held", or how little data there is while either side has under 5 stories.
const mistakesLine = ({ shown, held, enough }: RepoLearningReport["mistakes"]) =>
  enough ? `Known mistakes: recurred ${shown.recurred}/${shown.n} shown vs ${held.recurred}/${held.n} held` : `Known mistakes: not enough data (${shown.n} shown, ${held.n} held)`;

// What one repo's block shows: the targets, settings with their state, each promotion with its date and the numbers
// since, the memory status line, the top corrections, and the trend then → now with the cost values behind a sparkline.
// Read-only: rows carry text and numbers, no actions. When every merged story came through factory or pipeline merges,
// one sentence replaces targets, settings and promotions. A repo with nothing to show is left out.
export function learningRows(reports: RepoLearningReport[]) {
  return reports
    .filter(
      ({ promotions, settings, corrections, untracked, memory, mistakes, trend }) =>
        promotions.length > 0 || settings.length > 0 || corrections.length > 0 || untracked.total > 0 || memory.off !== null || memory.memoryStories + memory.holdoutStories > 0 || mistakes.shown.n + mistakes.held.n > 0 || trend.points.length > 0,
    )
    .map(({ repo, targets, settings, promotions, corrections, untracked, memory, mistakes, trend }) => ({
      repo,
      notice: untracked.all ? OUTSIDE : untracked.count > 0 ? `${untracked.count} of ${untracked.total} stories came through paths that don't record targets.` : null,
      targets: untracked.all
        ? []
        : (Object.keys(TARGET_LABEL) as (keyof typeof TARGET_LABEL)[]).map((metric) => `${TARGET_LABEL[metric]}: ${targets[metric].hit} hit, ${targets[metric].missed} missed`),
      settings: untracked.all ? [] : settings.map(({ at, key, from, to, state }) => `${at.slice(0, 10)} ${key} ${shown(from)} → ${shown(to)} (${state})`),
      corrections: corrections.map(({ kind, category, phrase }) => `${kind} ${category}: ${phrase}`),
      promotions: (untracked.all ? [] : promotions).map(({ at, key, from, to, why, after, rollback, rolledBack }) => {
        if (rollback) return `${at.slice(0, 10)} ${key} rolled back ${String(from)} → ${to === null ? "default" : String(to)}: ${why}`;
        const since = after ? `since: ${share(after.successShare)} success, ${after.medianCost === null ? "—" : dollars(after.medianCost)} median cost, ${num(after.meanRounds)} rounds (${after.count} stories)` : "no story merged since";
        return `${at.slice(0, 10)} ${key} ${String(from)} → ${String(to)}; ${since}${rolledBack ? `; rolled back ${rolledBack.at.slice(0, 10)}: ${rolledBack.why}` : ""}`;
      }),
      memory: memory.off
        ? `Memory off since ${memory.off.at.slice(0, 10)}`
        : `Memory ${memory.memoryStories} stories, holdout ${memory.holdoutStories}${memory.progress ? ` (${memory.progress})` : ""}`,
      mistakes: mistakesLine(mistakes),
      trend: [
        { label: "Cost", shift: shift(trend.costUsd.then, trend.costUsd.now, dollars) },
        { label: "Review rounds", shift: shift(trend.reviewRounds.then, trend.reviewRounds.now, num) },
        { label: "Exploration", shift: shift(trend.exploration.then, trend.exploration.now, num) },
      ],
      spark: sparkPath(trend.points.flatMap((point) => (point.costUsd === null ? [] : [point.costUsd])), 80, 20),
    }));
}
