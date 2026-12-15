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

// One activity line as a decision row, the same for the Story page and decisions.tsv: a line written before kinds existed
// reads as `note`, and one with no `by` was made by whoever `who` names.
export const decisionRow = (e: ActivityEntry) => ({ at: e.at, kind: e.kind ?? "note", by: e.by ?? e.who, text: e.text, why: e.why ?? "" });

const tsvCell =(value: string | undefined) =>
  (value ?? "").replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");

// The decisions as a TSV (`at kind by text why`, one row each, in the order given): backslash, tab, CR and LF are escaped so a row is one line.
export function decisionsTsv(decisions: { at: string; kind: string; by?: string; text: string; why?: string }[]): string {
  const rows = decisions.map((d) => [d.at, d.kind, d.by, d.text, d.why].map(tsvCell).join("\t"));
  return `${["at\tkind\tby\ttext\twhy", ...rows].join("\n")}\n`;
}

// The wording of a recover line: what the policy did about a cause, and the attempt when it retried.
export const recoverText = {
  retry: (cause: string, attempt: number, cap: number) => `Retrying: ${cause}, attempt ${attempt} of ${cap}`,
  advise: (id: string) => `Starting the advisor for ${id}`,
  giveUp: (id: string, cause: string) => `Loop is giving up on ${id} (${cause})`,
};

// The Review verdict line: first or second Review, who judged, and why (the top open finding when it sent the story back).
export function reviewDecision(
  storyId: string,
  after: { kind: "pr" | "fix"; unfixed?: string[] },
  meta: { second_review?: string; review_model?: string },
  topFinding: string | undefined,
): Decision {
  const second = Boolean(meta.second_review);
  const passed = after.kind === "pr";
  const unfixed = after.unfixed ?? [];
  return {
    kind: second ? "second-review" : "review",
    text: `${second ? "Second Review" : "Review"} ${passed ? "passed" : "sent"} ${storyId}${passed ? "" : " back to Implement"}`,
    by: (second ? meta.second_review : meta.review_model) || (second ? "second-review" : "review"),
    why: !passed
      ? (topFinding ?? "the Review failed without a checklist")
      : unfixed.length
        ? `${unfixed.length} non-blocking findings left unfixed; the first is: ${unfixed[0]}`
        : "no open findings",
  };
}
