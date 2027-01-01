// Story targets in the loop: the expected result, written when the Plan phase passes (see CONTEXT.md, "Story targets").
import { readFileSync, writeFileSync } from "node:fs";
import { writeFrontmatter } from "../harness-layout";
import { planFilesIn } from "../plan-files";
import { parseFrontmatter } from "../plan-render";
import { recordPlannedPaths } from "../related-story";
import { repoExpectedResult } from "../repo-pipeline";
import { fileSource } from "../repo-targets";
import { actualVsExpected, expectedFor, jsonLine, sameSize, sizeBucket, storyActuals, varianceOf, type StoryNumbers } from "../story-targets";
import type { ExpectedResult, LoopStep } from "../../shared/story-method";
import type { Initiative, StoryFile } from "./common";
import type { LoopContext } from "./context";

// The telemetry rows: the loop's own reader when it has one, else the telemetry file (the headless/MCP loop has no `readCost`).
export const rowsOf = (ctx: LoopContext) => (ctx.readCost ? ctx.readCost.rows() : fileSource().telemetry());

// Writes `planned_files`, `expected` (one-line JSON, or `null`) and, when expected is set, `expected_n` (the stories it came from) to the story from its `## Plan` and the repo's merged stories.
// A failure only warns: it never fails the plan step.
export async function recordExpected(ctx: LoopContext, init: Initiative, story: StoryFile, state: string): Promise<void> {
  recordPlannedPaths(story.path, state);
  try {
    const planned = planFilesIn(state).length;
    const bucket = sizeBucket(planned);
    const rows = bucket ? await rowsOf(ctx) : [];
    const stories = fileSource().stories(init.root);
    const expected = bucket ? expectedFor(stories, rows, bucket) : null;
    const n = bucket && expected ? sameSize(stories, bucket).length : null;
    writeFrontmatter(story.path, { ...(bucket ? { planned_files: planned } : {}), expected: jsonLine(expected), ...(n ? { expected_n: n } : {}) });
  } catch (error) {
    console.warn("orchestrator: story targets (expected) failed", story.id, error);
  }
}

// The `expected` frontmatter value as numbers; the string "null", a missing value and bad JSON are all null.
function parseExpected(raw: string | undefined): StoryNumbers | null {
  if (!raw || raw === "null") return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? (value as StoryNumbers) : null;
  } catch {
    return null;
  }
}

// The `## Expected result` data for a step: the story's `expected` and `planned_files` with its actuals so far, or null.
// Only Implement, Review and Fix get it, and not a holdout story or a repo that sets `"expectedResult": false`.
// Null too when its cost or review rounds is null, and on a read failure (a warning: the step still starts).
// The caller skips the second Review and a recheck, as it does for the memory brief. Read after the memory pass, which writes the arm.
export async function expectedResultFor(ctx: LoopContext, init: Initiative, story: StoryFile, worktree: string | null, step: LoopStep): Promise<ExpectedResult | null> {
  if (!["implement", "review", "fix"].includes(step) || !repoExpectedResult(worktree)) return null;
  try {
    const text = readFileSync(story.path, "utf8");
    const meta = parseFrontmatter(text).meta;
    const expected = parseExpected(meta.expected);
    if (meta.memory_arm === "holdout" || !expected || expected.costUsd === null || expected.reviewRounds === null) return null;
    const actual = storyActuals({ initiative: init.slug, id: story.id, mergedAt: "", text }, await rowsOf(ctx));
    const n = Number(meta.expected_n);
    return {
      costUsd: expected.costUsd,
      reviewRounds: expected.reviewRounds,
      files: Number(meta.planned_files),
      ...(n > 0 ? { n } : {}),
      actual: { costUsd: actual.costUsd, reviewRounds: actual.reviewRounds, fixAttempts: actual.fixAttempts },
    };
  } catch (error) {
    console.warn("orchestrator: story targets (expected result) failed", story.id, error);
    return null;
  }
}

// At merge: adds the `### Actual vs expected` Outcome entry and writes `variance` (one-line JSON, or `null`).
// Reads the story after `merged_at` is written. A failure only warns: it never undoes the merge.
export async function recordVariance(ctx: LoopContext, init: Initiative, story: StoryFile): Promise<void> {
  try {
    const text = readFileSync(story.path, "utf8");
    const meta = parseFrontmatter(text).meta;
    const expected = parseExpected(meta.expected);
    const rows = await rowsOf(ctx);
    const actual = storyActuals({ initiative: init.slug, id: story.id, mergedAt: meta.merged_at ?? "", text }, rows);
    writeFileSync(story.path, actualVsExpected(text, actual, expected), "utf8");
    writeFrontmatter(story.path, { variance: expected ? jsonLine(varianceOf(actual, expected)) : "null" });
  } catch (error) {
    console.warn("orchestrator: story targets (variance) failed", story.id, error);
  }
}
