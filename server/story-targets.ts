// Story targets (see CONTEXT.md, "Story targets"): a story's size bucket and its actual numbers, from its text and telemetry rows.
import { appendOutcome, readOutcome } from "../shared/story-outcome";
import type { TelemetryRow } from "./context-telemetry";
import { parseFrontmatter } from "./plan-render";
import { MIN_TARGET_STORIES, median, type StoryInput, WINDOW } from "./repo-targets";

// Planned file count, in three sizes.
export type SizeBucket = "1-3" | "4-8" | "9+";

// One story's four numbers; cost and minutes are null when the story has no telemetry rows.
export type StoryNumbers = {
  // USD, to the cent.
  costUsd: number | null;
  // Failed reviews plus the one that passed.
  reviewRounds: number | null;
  fixAttempts: number | null;
  // Whole minutes from the first telemetry row to merge.
  minutes: number | null;
};

export function sizeBucket(plannedFiles: number): SizeBucket | null {
  if (!Number.isFinite(plannedFiles) || plannedFiles < 1) return null;
  return plannedFiles <= 3 ? "1-3" : plannedFiles <= 8 ? "4-8" : "9+";
}

export function storyActuals(story: StoryInput, rows: TelemetryRow[]): StoryNumbers {
  const mine = rows.filter((row) => row.initiative === story.initiative && row.story === story.id);
  const outcome = readOutcome(story.text);
  const first = Math.min(...mine.map((row) => Date.parse(row.at)));
  const minutes = Math.round((Date.parse(story.mergedAt) - first) / 60_000);
  const cost = mine.reduce((sum, row) => sum + (row.turnCostUsd ?? 0), 0);
  return {
    costUsd: mine.length ? Math.round(cost * 100) / 100 : null,
    reviewRounds: outcome.reviewRounds + 1,
    fixAttempts: outcome.fixAttempts,
    minutes: mine.length && Number.isFinite(minutes) ? minutes : null,
  };
}

// The last 20 merged stories of this size bucket, oldest first: the stories an expected result comes from.
export const sameSize = (stories: StoryInput[], bucket: SizeBucket): StoryInput[] =>
  stories
    .filter((story) => Number.isFinite(Date.parse(story.mergedAt)))
    .filter((story) => sizeBucket(Number(parseFrontmatter(story.text).meta.planned_files)) === bucket)
    .sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt))
    .slice(-WINDOW);

// Per metric: the median of the last 20 merged stories of this bucket; null where under 5 have a value, and null overall under 5 stories.
export function expectedFor(stories: StoryInput[], rows: TelemetryRow[], bucket: SizeBucket | null): StoryNumbers | null {
  if (!bucket) return null;
  const same = sameSize(stories, bucket);
  if (same.length < MIN_TARGET_STORIES) return null;
  const actuals = same.map((story) => storyActuals(story, rows));
  const usual = (pick: (n: StoryNumbers) => number | null) => {
    const values = actuals.map(pick).filter((v): v is number => v !== null);
    return values.length < MIN_TARGET_STORIES ? null : median(values);
  };
  const cost = usual((n) => n.costUsd);
  const minutes = usual((n) => n.minutes);
  return {
    costUsd: cost === null ? null : Math.round(cost * 100) / 100,
    reviewRounds: usual((n) => n.reviewRounds),
    fixAttempts: usual((n) => n.fixAttempts),
    minutes: minutes === null ? null : Math.round(minutes),
  };
}

// Per metric: actual ÷ expected to 2 places; null where either is null or expected is 0, and for every metric when there is no expected.
export function varianceOf(actual: StoryNumbers, expected: StoryNumbers | null): StoryNumbers {
  const ratio = (a: number | null, e: number | null | undefined) => (a === null || !e ? null : Math.round((a / e) * 100) / 100);
  return {
    costUsd: ratio(actual.costUsd, expected?.costUsd),
    reviewRounds: ratio(actual.reviewRounds, expected?.reviewRounds),
    fixAttempts: ratio(actual.fixAttempts, expected?.fixAttempts),
    minutes: ratio(actual.minutes, expected?.minutes),
  };
}

// The numbers as one line of JSON, for a flat `key: value` frontmatter line.
export const jsonLine = (value: StoryNumbers | null): string => JSON.stringify(value);

// Adds an `### Actual vs expected` entry under `## Outcome`; repeating it returns the text unchanged.
export function actualVsExpected(text: string, actual: StoryNumbers, expected: StoryNumbers | null): string {
  if (!expected) return appendOutcome(text, { kind: "actual-vs-expected", lines: ["No expected result for this story."] });
  const show = (n: number | null | undefined, money = false) => (n == null ? "n/a" : money ? `$${n.toFixed(2)}` : String(n));
  const line = (label: string, a: number | null, e: number | null, money = false) => `- ${label}: ${show(a, money)} (expected ${show(e, money)})`;
  return appendOutcome(text, {
    kind: "actual-vs-expected",
    lines: [
      line("Cost", actual.costUsd, expected.costUsd, true),
      line("Review rounds", actual.reviewRounds, expected.reviewRounds),
      line("Fix attempts", actual.fixAttempts, expected.fixAttempts),
      line("Minutes", actual.minutes, expected.minutes),
    ],
  });
}
