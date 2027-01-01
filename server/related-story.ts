import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ActivityEntry, DecisionKind } from "../shared/control-room";
import { type Outcome, readOutcome } from "../shared/story-outcome";
import { storyDecisions } from "./decision-log";
import { PHASES_DIR, dirsIn, readStoryFiles, writeFrontmatter } from "./harness-layout";
import { assignArm } from "./holdout";
import { planFilesIn } from "./plan-files";
import { repoRelatedStory } from "./repo-pipeline";
import { initiativeOfStory } from "./story-record";

export type RelatedStory = {
  id: string;
  status: "merged" | "blocked";
  at: string;
  pr: string;
  blockedReason: string;
  outcome: Outcome;
  decisions: (ActivityEntry & { kind: DecisionKind })[];
};

// A path-like token: has a `/`, or is a name ending in a 2 to 5 letter extension.
const PATH_TOKEN = /[\w@.-]+(?:\/[\w@.-]+)+|[\w@-][\w@.-]*\.[A-Za-z][A-Za-z0-9]{1,4}\b/g;

const normalise = (path: string) => path.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\.+$/, "");
const pathsIn = (text: string) => new Set((text.match(PATH_TOKEN) ?? []).map(normalise));

// Writes `planned_paths` (the `## Plan` files as a comma list) to the story; nothing when the plan lists none. Only warns on failure.
export function recordPlannedPaths(storyPath: string, state: string): void {
  try {
    const paths = planFilesIn(state);
    if (paths.length) writeFrontmatter(storyPath, { planned_paths: paths.join(",") });
  } catch (error) {
    console.warn("orchestrator: planned paths failed", storyPath, error);
  }
}

// The earlier merged or blocked story in the same initiative that shares a file path with this one; the most recent wins.
export function relatedStory(initiativeDir: string, storyId: string, storyText: string): RelatedStory | null {
  const wanted = pathsIn(storyText);
  if (!wanted.size) return null;
  let best: { story: ReturnType<typeof readStoryFiles>[number]; status: "merged" | "blocked"; at: string } | null = null;
  for (const phase of dirsIn(join(initiativeDir, PHASES_DIR))) {
    for (const story of readStoryFiles(join(initiativeDir, PHASES_DIR, phase))) {
      const status = story.meta.status;
      if (story.id === storyId || (status !== "merged" && status !== "blocked")) continue;
      const planned = (story.meta.planned_paths ?? "").split(",").map((p) => normalise(p.trim()));
      const theirs = pathsIn(story.body);
      if (![...planned, ...theirs].some((path) => wanted.has(path))) continue;
      const at = (status === "merged" ? story.meta.merged_at : story.meta.blocked_at) ?? "";
      if (!best || Date.parse(at || "0") >= Date.parse(best.at || "0")) best = { story, status, at };
    }
  }
  if (!best) return null;
  const { story, status, at } = best;
  return {
    id: story.id,
    status,
    at,
    pr: story.meta.pr ?? "",
    blockedReason: story.meta.blocked_reason ?? "",
    outcome: readOutcome(readFileSync(story.path, "utf8")),
    decisions: storyDecisions(initiativeDir, story.id),
  };
}

const MAX_LINES = 20;
const MAX_CHARS = 200;

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

// The lines the story block shows: header, then outcome, then the newest non-note decisions; at most 20 lines of 200 characters.
export function relatedLines(found: RelatedStory): string[] {
  const { outcome } = found;
  const head = found.status === "merged" ? `${found.id} merged ${found.pr}`.trim() : `${found.id} blocked: ${found.blockedReason}`.trim();
  const counts = [
    outcome.reviewRounds ? plural(outcome.reviewRounds, "review round") : "",
    outcome.fixAttempts ? plural(outcome.fixAttempts, "fix attempt") : "",
  ].filter(Boolean);
  const outcomeLines = outcome.entries.flatMap((entry) => [entry.title, ...entry.lines]);
  const decisions = found.decisions
    .filter((d) => d.kind !== "note")
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((d) => `${d.kind}: ${d.text}`);
  return [[head, ...counts].join(", "), ...outcomeLines, ...decisions].slice(0, MAX_LINES).map((line) => line.slice(0, MAX_CHARS));
}

// Plan's related story lines, or nothing: the repo turned it off, no earlier story shares a file, or the story is in the
// holdout arm. A match writes `related_story` and `related_shown` (false for the holdout) so the report can compare.
// Not gated on memory: the arm is assigned here when none is set. Only warns on a failed write.
export function relatedForPlan(cwd: string | null, story: { id: string; path: string }): string[] | undefined {
  if (!repoRelatedStory(cwd)) return undefined;
  const init = initiativeOfStory(story);
  const found = relatedStory(init.dir, story.id, readFileSync(story.path, "utf8"));
  if (!found) return undefined;
  const arm = assignArm(story.path, `${init.slug}/${story.id}`, (error) => console.warn("orchestrator: memory arm failed", story.path, error));
  const shown = arm === "memory";
  try {
    writeFrontmatter(story.path, { related_story: found.id, related_shown: String(shown) });
  } catch (error) {
    console.warn("orchestrator: related story record failed", story.path, error);
  }
  return shown ? relatedLines(found) : undefined;
}
