import { basename, dirname } from "node:path";
import type { ActivityEntry, DecisionKind } from "../shared/control-room";
import { activityFile, appendActivity, readActivity } from "./activity-log";

export type Decision = { kind: DecisionKind; text: string; by: string; why: string };

const WHY_MAX = 200;
const oneLine = (why: string) => (why.split("\n")[0] ?? "").trim().slice(0, WHY_MAX);

// Append one decision line for a story (or null for an initiative-level one). Never throws: the log is a record, not a gate.
export function recordDecisionIn(initiativeDir: string, storyId: string | null, d: Decision) {
  try {
    appendActivity(initiativeDir, {
      at: new Date().toISOString(),
      who: d.by === "you" ? "you" : "loop",
      text: d.text,
      story: storyId,
      initiative: basename(initiativeDir),
      kind: d.kind,
      by: d.by,
      why: oneLine(d.why),
    });
  } catch {
    // Nothing to do: a decision line must not fail a step.
  }
}

// A story file sits at <initiative>/phases/<phase>/stories/<id>.md.
export function recordDecision(story: { path: string; id: string }, d: Decision) {
  recordDecisionIn(dirname(dirname(dirname(dirname(story.path)))), story.id, d);
}

// One story's decision lines, oldest first; a line written before kinds existed reads as `note`.
export function storyDecisions(initiativeDir: string, storyId: string): (ActivityEntry & { kind: DecisionKind })[] {
  return readActivity([activityFile(initiativeDir)])
    .filter((e) => e.story === storyId)
    .reverse()
    .map((e) => ({ ...e, kind: e.kind ?? "note" }));
}

// The wording of a recover line: what the policy did about a cause, and the attempt when it retried.
export const recoverText = {
  retry: (cause: string, attempt: number, cap: number) => `Retrying: ${cause}, attempt ${attempt} of ${cap}`,
  advise: (id: string) => `Starting the advisor for ${id}`,
};
