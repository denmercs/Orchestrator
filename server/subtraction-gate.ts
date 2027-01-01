import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { phaseLabel } from "../shared/orchestration";
import { storyShape } from "../shared/story-shape";
import { recordDecisionIn } from "./decision-log";
import { readStoryFiles, writeFrontmatter } from "./harness-layout";
import { type Initiative, isMerged, phaseMeta, type StoryFile } from "./initiative-loop/common";
import { nextStoryFile, setVerdict } from "./phase-acceptance";
import { recordedNet } from "./phase-summary";

/** The phase's net source lines: merged stories only, a blank `net_lines` counting 0, as the Phase summary totals it. */
export const phaseNetLines = (stories: StoryFile[]) => stories.filter(isMerged).reduce((sum, story) => sum + (recordedNet(story) ?? 0), 0);

/** True once a story with `shape: subtract` has merged with a negative `net_lines`, whoever filed it. */
export const subtractionDone = (stories: StoryFile[]) => stories.some((story) => isMerged(story) && storyShape(story.meta) === "subtract" && (recordedNet(story) ?? 0) < 0);

export const SUBTRACT_BODY = "Delete, merge or simplify code in this phase until the phase's net source lines are lower than before this story. The story must merge net-negative (its `net_lines` below 0).";

/**
 * Runs on every merge, before acceptance is marked due, but only acts once every non-subtract story has merged.
 * `clear`: the phase is still open, is under `line` (0 turns the gate off) or a subtract story merged net-negative.
 * `filed`: over the line, so one `shape: subtract` todo story was filed. `waiting`: that story is still open.
 * `blocked`: a subtract story merged without a net reduction, so the phase is blocked instead of refiled (once);
 * a phase already blocked for another reason keeps that block.
 */
export function gateSubtraction(init: Initiative, phaseDir: string, line: number): "clear" | "filed" | "waiting" | "blocked" {
  const stories = readStoryFiles(phaseDir);
  if (!stories.filter((story) => storyShape(story.meta) !== "subtract").every(isMerged)) return "clear";
  if (line <= 0 || phaseNetLines(stories) <= line || subtractionDone(stories)) return "clear";
  const subtract = stories.filter((story) => storyShape(story.meta) === "subtract");
  const meta = phaseMeta(phaseDir);
  const label = phaseLabel(meta.phase ?? "");
  const note = (text: string, why: string) => recordDecisionIn(init.dir, null, { kind: "acceptance", text, by: "subtraction gate", why });
  if (subtract.some((story) => !isMerged(story))) return "waiting";
  if (subtract.length > 0) {
    if (meta.acceptance?.trim().toLowerCase() === "blocked") return "blocked";
    const why = `The subtract story merged without a net reduction and ${label} is still over ${line} net lines.`;
    const file = join(phaseDir, "phase.md");
    setVerdict(file, "blocked", why);
    writeFrontmatter(file, { block_cause: "guardrail", blocked_at: new Date().toISOString() });
    note(`Subtraction gate blocked ${label}`, why);
    return "blocked";
  }
  const title = `Subtract: ${meta.title || label}`;
  const { id, path } = nextStoryFile(init, phaseDir, title);
  writeFileSync(path, `---\nid: ${id}\ntitle: ${title}\nstatus: todo\nshape: subtract\ndiscovered_from: subtraction-gate\n---\n\n${SUBTRACT_BODY}\n`, "utf8");
  note(`Subtraction gate filed ${id} for ${label}`, `${label} is over ${line} net lines.`);
  return "filed";
}
