import { LOOP_CAUSES } from "../shared/block-cause";
import { SC6_LINE, overLine, type OverheadShares } from "../shared/context";
import type { TelemetryRow } from "./context-telemetry";

export { SC6_LINE, overLine, type OverheadShares };

export type LoopOverhead = { wastedUsd: number; totalUsd: number; wastedMs: number; totalMs: number; failures: number };

// An attempt is wasted when it ended failed/blocked with a loop cause. Rows from before `cause` existed: only
// recover's relaunch wrote `failed`, so that counts as the loop's; a blocked one without a cause does not.
function wasted(row: TelemetryRow): boolean {
  if (row.outcome !== "failed" && row.outcome !== "blocked") return false;
  if (row.cause) return LOOP_CAUSES.includes(row.cause);
  return row.outcome === "failed";
}

// `match` picks the rows in scope (an initiative, a set of stories, a time window); everything else is ignored.
// Under a time window, a wasted attempt's wall time goes to the window it ended in (its full durationMs, no
// clipping), while its spend counts only the turns inside the window.
export function loopOverhead(rows: TelemetryRow[], match: (row: TelemetryRow) => boolean): LoopOverhead {
  const scoped = rows.filter(match);
  const result: LoopOverhead = { wastedUsd: 0, totalUsd: 0, wastedMs: 0, totalMs: 0, failures: 0 };
  const turns = scoped.filter(
    (row) => (row.event === "turn" || row.event === "turn.stopped") && typeof row.turnCostUsd === "number",
  );
  for (const turn of turns) result.totalUsd += turn.turnCostUsd ?? 0;
  for (const row of scoped) {
    if (row.event !== "step.end" || typeof row.durationMs !== "number") continue;
    result.totalMs += row.durationMs;
    if (!wasted(row)) continue;
    result.wastedMs += row.durationMs;
    result.failures += 1;
    const { startedAt } = row;
    if (!startedAt) continue;
    for (const turn of turns) {
      if (turn.story === row.story && turn.initiative === row.initiative && turn.at >= startedAt && turn.at <= row.at) {
        result.wastedUsd += turn.turnCostUsd ?? 0;
      }
    }
  }
  return result;
}

// A share is null, never 0 or NaN, when there is nothing to divide by.
export function overheadShares(overhead: LoopOverhead): OverheadShares {
  return {
    spend: overhead.totalUsd > 0 ? overhead.wastedUsd / overhead.totalUsd : null,
    wall: overhead.totalMs > 0 ? overhead.wastedMs / overhead.totalMs : null,
  };
}

export const TREND_WEEKS = 8;
export const MIN_WEEKS = 4;

export type OverheadWeek = { start: string; spend: number | null; wall: number | null; failures: number; hasData: boolean };
export type OverheadDirection = "down" | "up" | "flat" | "not enough data yet";
export type OverheadTrend = { weeks: OverheadWeek[]; direction: OverheadDirection };

const DAY_MS = 86_400_000;

// Mean failures per week of the older half of the weeks with data against the newer half.
function directionOf(weeks: OverheadWeek[]): OverheadDirection {
  const counts = weeks.filter((week) => week.hasData).map((week) => week.failures);
  if (counts.length < MIN_WEEKS) return "not enough data yet";
  const half = Math.floor(counts.length / 2);
  const mean = (part: number[]) => part.reduce((sum, n) => sum + n, 0) / part.length;
  const older = mean(counts.slice(0, half));
  const newer = mean(counts.slice(counts.length - half));
  return newer < older ? "down" : newer > older ? "up" : "flat";
}

// The last TREND_WEEKS 7-day UTC buckets ending with `today` (inclusive), oldest first. `start` is a bucket's first day.
export function overheadTrend(rows: TelemetryRow[], today: string): OverheadTrend {
  const end = Date.parse(`${today}T00:00:00.000Z`) + DAY_MS;
  const weeks: OverheadWeek[] = [];
  for (let i = TREND_WEEKS - 1; i >= 0; i--) {
    const from = end - (i + 1) * 7 * DAY_MS;
    const to = from + 7 * DAY_MS;
    const inWeek = (row: TelemetryRow) => {
      const at = Date.parse(row.at);
      return at >= from && at < to;
    };
    const overhead = loopOverhead(rows, inWeek);
    const { spend, wall } = overheadShares(overhead);
    weeks.push({
      start: new Date(from).toISOString().slice(0, 10),
      spend,
      wall,
      failures: overhead.failures,
      hasData: rows.some((row) => row.event === "step.end" && inWeek(row)),
    });
  }
  return { weeks, direction: directionOf(weeks) };
}
