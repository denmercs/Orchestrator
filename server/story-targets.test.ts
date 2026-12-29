import assert from "node:assert/strict";
import { test } from "node:test";
import type { TelemetryRow } from "./context-telemetry";
import type { StoryInput } from "./repo-targets";
import { actualVsExpected, expectedFor, jsonLine, sizeBucket, storyActuals, type StoryNumbers, varianceOf } from "./story-targets";

function row(at: string, extra: Partial<TelemetryRow> = {}): TelemetryRow {
  return { at, agentId: "a1", provider: "claude", step: "implement", used: 1000, max: 200_000, event: "turn", initiative: "init", story: "s1", ...extra };
}

const story = (text: string): StoryInput => ({ initiative: "init", id: "s1", mergedAt: "2026-10-01T11:30:00.000Z", text });

const TEXT = "---\ntitle: One\nreview_rounds: 2\nfix_attempts: 1\n---\n\n## Outcome\n";

test("sizeBucket sorts a planned file count into 1-3, 4-8 or 9+", () => {
  assert.equal(sizeBucket(1), "1-3");
  assert.equal(sizeBucket(3), "1-3");
  assert.equal(sizeBucket(4), "4-8");
  assert.equal(sizeBucket(8), "4-8");
  assert.equal(sizeBucket(9), "9+");
  assert.equal(sizeBucket(40), "9+");
});

test("sizeBucket gives null for a count that is not a positive number", () => {
  assert.equal(sizeBucket(0), null);
  assert.equal(sizeBucket(-2), null);
  assert.equal(sizeBucket(Number.NaN), null);
  assert.equal(sizeBucket(Number.POSITIVE_INFINITY), null);
});

test("storyActuals sums turn cost to cents, counts the first review as a round and times first row to merge", () => {
  // Arrange: three rows of this story (the session total `costUsd` must not be summed), plus another story's row.
  const rows = [
    row("2026-10-01T10:00:00.000Z", { turnCostUsd: 0.504, costUsd: 0.504 }),
    row("2026-10-01T10:30:00.000Z", { turnCostUsd: 0.5, costUsd: 1.004 }),
    row("2026-10-01T10:45:00.000Z", { turnCostUsd: 0.25, costUsd: 1.254 }),
    row("2026-10-01T09:00:00.000Z", { turnCostUsd: 9, story: "other" }),
  ];

  // Act.
  const actual = storyActuals(story(TEXT), rows);

  // Assert: 1.254 -> 1.25; 2 failed reviews + the passing one = 3; 10:00 to 11:30 = 90 minutes.
  assert.deepEqual(actual, { costUsd: 1.25, reviewRounds: 3, fixAttempts: 1, minutes: 90 });
});

test("storyActuals leaves cost and minutes null when the story has no telemetry rows", () => {
  // Another initiative's row with the same story id is not this story's.
  const rows = [row("2026-10-01T10:00:00.000Z", { turnCostUsd: 3, initiative: "elsewhere" })];

  const actual = storyActuals(story("---\ntitle: One\n---\n"), rows);

  assert.deepEqual(actual, { costUsd: null, reviewRounds: 1, fixAttempts: 0, minutes: null });
});

// Story n of a repo: merged n minutes after its one telemetry row, costing n dollars, with n fix attempts and n failed reviews.
function comparable(n: number, plannedFiles: number | null = 5, withRows = true) {
  const id = `s${n}`;
  const mergedAt = new Date(Date.UTC(2026, 9, 1, 12, n)).toISOString();
  const planned = plannedFiles === null ? "" : `planned_files: ${plannedFiles}\n`;
  const text = `---\ntitle: ${id}\n${planned}review_rounds: ${n}\nfix_attempts: ${n}\n---\n`;
  const rows = withRows ? [row(new Date(Date.parse(mergedAt) - n * 60_000).toISOString(), { story: id, turnCostUsd: n })] : [];
  return { story: { initiative: "init", id, mergedAt, text } satisfies StoryInput, rows };
}

const gather = (items: ReturnType<typeof comparable>[]) => ({ stories: items.map((i) => i.story), rows: items.flatMap((i) => i.rows) });

test("expectedFor takes the median of each metric over the last 20 stories of the bucket, whatever order they arrive in", () => {
  // Arrange: 22 stories of 4-8 files, n = 1..22, handed over newest first.
  const { stories, rows } = gather(Array.from({ length: 22 }, (_, i) => comparable(i + 1)).reverse());

  // Act.
  const expected = expectedFor(stories, rows, "4-8");

  // Assert: stories 3..22 count (the first 2 fall out of the window). Medians are 12.5 of 3..22; reviewRounds is n + 1 so 13.5; minutes 12.5 round to 13.
  assert.deepEqual(expected, { costUsd: 12.5, reviewRounds: 13.5, fixAttempts: 12.5, minutes: 13 });
});

test("expectedFor ignores stories of other buckets and stories with no planned_files", () => {
  // Arrange: five 4-8 stories (n = 1..5) among huge-valued strangers.
  const mine = [1, 2, 3, 4, 5].map((n) => comparable(n));
  const strangers = [comparable(100, 2), comparable(101, 12), comparable(102, null), comparable(103, 0)];
  const { stories, rows } = gather([...strangers, ...mine]);

  const expected = expectedFor(stories, rows, "4-8");

  assert.deepEqual(expected, { costUsd: 3, reviewRounds: 4, fixAttempts: 3, minutes: 3 });
});

test("expectedFor is null with fewer than 5 comparable stories, or with no bucket", () => {
  const four = gather([1, 2, 3, 4].map((n) => comparable(n)));
  const five = gather([1, 2, 3, 4, 5].map((n) => comparable(n)));

  assert.equal(expectedFor(four.stories, four.rows, "4-8"), null);
  assert.equal(expectedFor(five.stories, five.rows, "1-3"), null);
  assert.equal(expectedFor(five.stories, five.rows, null), null);
});

test("expectedFor leaves a metric null when fewer than 5 stories have a value for it", () => {
  // Arrange: five comparable stories, but only the last 4 have telemetry rows.
  const { stories, rows } = gather([comparable(1, 5, false), ...[2, 3, 4, 5].map((n) => comparable(n))]);

  const expected = expectedFor(stories, rows, "4-8");

  assert.deepEqual(expected, { costUsd: null, reviewRounds: 4, fixAttempts: 3, minutes: null });
});

test("storyActuals gives null minutes, not NaN, when merged_at is empty", () => {
  const actual = storyActuals({ ...story(TEXT), mergedAt: "" }, [row("2026-10-01T10:00:00.000Z", { turnCostUsd: 1 })]);

  assert.equal(actual.minutes, null);
  assert.equal(actual.costUsd, 1);
});

test("expectedFor skips a story with no parseable merged_at, so minutes never turns NaN", () => {
  // Arrange: five good stories (n = 1..5) plus one whose merged_at is empty.
  const bad = comparable(6);
  bad.story.mergedAt = "";
  const { stories, rows } = gather([bad, ...[1, 2, 3, 4, 5].map((n) => comparable(n))]);

  const expected = expectedFor(stories, rows, "4-8");

  assert.deepEqual(expected, { costUsd: 3, reviewRounds: 4, fixAttempts: 3, minutes: 3 });
});

const numbers = (extra: Partial<StoryNumbers> = {}): StoryNumbers => ({ costUsd: 1, reviewRounds: 1, fixAttempts: 1, minutes: 1, ...extra });

test("varianceOf divides each actual by its expected, to 2 places", () => {
  const actual = numbers({ costUsd: 3, reviewRounds: 1, fixAttempts: 5, minutes: 10 });
  const expected = numbers({ costUsd: 1.5, reviewRounds: 3, fixAttempts: 5, minutes: 4 });

  assert.deepEqual(varianceOf(actual, expected), { costUsd: 2, reviewRounds: 0.33, fixAttempts: 1, minutes: 2.5 });
});

test("varianceOf is null for a metric whose expected is 0 or null, and for one whose actual is null, leaving the rest", () => {
  const actual = numbers({ costUsd: 4, reviewRounds: 2, fixAttempts: 3, minutes: null });
  const expected = numbers({ costUsd: 0, reviewRounds: null, fixAttempts: 3, minutes: 5 });

  assert.deepEqual(varianceOf(actual, expected), { costUsd: null, reviewRounds: null, fixAttempts: 1, minutes: null });
});

test("varianceOf is null for every metric when there is no expected", () => {
  assert.deepEqual(varianceOf(numbers(), null), { costUsd: null, reviewRounds: null, fixAttempts: null, minutes: null });
});

const ENTRY = "### Actual vs expected";

test("actualVsExpected adds one entry under Outcome with a line per metric, actual against expected", () => {
  // Arrange: expected has no minutes, so that line must say n/a.
  const actual = numbers({ costUsd: 2.1, reviewRounds: 3, fixAttempts: 1, minutes: 96 });
  const expected = numbers({ costUsd: 1.84, reviewRounds: 2, fixAttempts: 0, minutes: null });

  const text = actualVsExpected(TEXT, actual, expected);

  assert.ok(
    text.endsWith(
      `${ENTRY}\n- Cost: $2.10 (expected $1.84)\n- Review rounds: 3 (expected 2)\n- Fix attempts: 1 (expected 0)\n- Minutes: 96 (expected n/a)\n`,
    ),
  );
  assert.ok(text.startsWith(TEXT.trimEnd()));
});

test("actualVsExpected writes a single no-expected line when there is no expected result", () => {
  const text = actualVsExpected(TEXT, numbers(), null);

  assert.ok(text.endsWith(`${ENTRY}\nNo expected result for this story.\n`));
  assert.ok(!text.includes("- Cost:"));
});

test("actualVsExpected twice with the same inputs leaves one entry and the same text", () => {
  const once = actualVsExpected(TEXT, numbers(), numbers());

  assert.equal(actualVsExpected(once, numbers(), numbers()), once);
  assert.equal(once.split(ENTRY).length - 1, 1);
});

test("jsonLine writes the numbers as one JSON line, and null as the word null", () => {
  assert.equal(jsonLine({ costUsd: 1.84, reviewRounds: 2, fixAttempts: 0, minutes: 96 }), '{"costUsd":1.84,"reviewRounds":2,"fixAttempts":0,"minutes":96}');
  assert.equal(jsonLine(null), "null");
});
