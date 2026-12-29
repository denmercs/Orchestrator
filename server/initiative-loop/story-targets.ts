// Story targets in the loop: the expected result, written when the Plan phase passes (see CONTEXT.md, "Story targets").
import { readFileSync, writeFileSync } from "node:fs";
import { writeFrontmatter } from "../harness-layout";
import { planFilesIn } from "../plan-files";
import { parseFrontmatter } from "../plan-render";
import { fileSource } from "../repo-targets";
import { actualVsExpected, expectedFor, jsonLine, sizeBucket, storyActuals, varianceOf, type StoryNumbers } from "../story-targets";
import type { Initiative, StoryFile } from "./common";
import type { LoopContext } from "./context";

// The telemetry rows: the loop's own reader when it has one, else the telemetry file (the headless/MCP loop has no `readCost`).
export const rowsOf = (ctx: LoopContext) => (ctx.readCost ? ctx.readCost.rows() : fileSource().telemetry());

// Writes `planned_files` and `expected` (one-line JSON, or `null`) to the story from its `## Plan` and the repo's merged stories.
// A failure only warns: it never fails the plan step.
export async function recordExpected(ctx: LoopContext, init: Initiative, story: StoryFile, state: string): Promise<void> {
  try {
    const planned = planFilesIn(state).length;
    const bucket = sizeBucket(planned);
    const rows = bucket ? await rowsOf(ctx) : [];
    const expected = bucket ? expectedFor(fileSource().stories(init.root), rows, bucket) : null;
    writeFrontmatter(story.path, { ...(bucket ? { planned_files: planned } : {}), expected: jsonLine(expected) });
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
