import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DECISION_KINDS, type ActivityEntry, type DecisionKind } from "../shared/control-room";

export const activityFile = (initiativeDir: string) => join(initiativeDir, "activity.jsonl");

// Append one entry to an initiative's activity file. The log is a record, not a gate: failures are swallowed.
export function appendActivity(initiativeDir: string, entry: ActivityEntry) {
  const file = activityFile(initiativeDir);
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
  } catch {
    // Nothing to do: an action must not fail because its log line could not be written.
  }
}

const PAST: Record<string, string> = { approve: "approved", nudge: "nudged", restart: "restarted", retry: "retried", leave: "left" };

// H1 lines have no `text`; build it from the action and story.
function textOf(line: Record<string, unknown>): string | null {
  if (typeof line.text === "string") return line.text;
  if (typeof line.action !== "string") return null;
  const verb = PAST[line.action] ?? line.action;
  return typeof line.story === "string" ? `You ${verb} ${line.story}` : `You ${verb}`;
}

function parse(raw: string): ActivityEntry | null {
  let line: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    line = value as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = textOf(line);
  if (typeof line.at !== "string" || text === null) return null;
  const entry: ActivityEntry = { at: line.at, who: line.who === "loop" ? "loop" : "you", text, story: typeof line.story === "string" ? line.story : null };
  if (typeof line.initiative === "string") entry.initiative = line.initiative;
  if (typeof line.kind === "string" && (DECISION_KINDS as readonly string[]).includes(line.kind)) entry.kind = line.kind as DecisionKind;
  if (typeof line.by === "string") entry.by = line.by;
  if (typeof line.why === "string") entry.why = line.why;
  return entry;
}

// Entries from every listed file, newest first, optionally one side only and capped.
export function readActivity(files: string[], options: { who?: "you" | "loop"; limit?: number } = {}): ActivityEntry[] {
  const entries: ActivityEntry[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const raw of content.split("\n")) {
      const entry = raw.trim() ? parse(raw) : null;
      if (entry && (!options.who || entry.who === options.who)) entries.push(entry);
    }
  }
  // Lines are appended in order, so of two entries stamped the same millisecond the later line is newer:
  // reverse before the (stable) sort so ties come back last-written first.
  entries.reverse().sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return options.limit === undefined ? entries : entries.slice(0, options.limit);
}
