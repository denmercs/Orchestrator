import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ActivityEntry, DecisionKind } from "../shared/control-room";
import { type Outcome, readOutcome } from "../shared/story-outcome";
import { storyDecisions } from "./decision-log";
import { PHASES_DIR, dirsIn, readStoryFiles, writeFrontmatter } from "./harness-layout";
import { readArm } from "./holdout";
import { planFilesIn } from "./plan-files";
import { parseFrontmatter } from "./plan-render";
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

// Below this many earlier stories there is no "most stories" to measure, so no path is left out as common.
const MIN_FOR_COMMON = 4;
const time = (at: string) => Date.parse(at) || 0;

// The earlier merged or blocked story in the same initiative that shares a file path with this one; the most recent wins.
// A path named by more than half of the other stories (the gap register, CONTEXT.md) says nothing, so it is left out.
export function relatedStory(initiativeDir: string, storyId: string, storyText: string): RelatedStory | null {
  const others = dirsIn(join(initiativeDir, PHASES_DIR))
    .flatMap((phase) => readStoryFiles(join(initiativeDir, PHASES_DIR, phase)))
    .filter((story) => story.id !== storyId)
    .map((story) => ({ story, paths: new Set([...(story.meta.planned_paths ?? "").split(",").map((p) => normalise(p.trim())), ...pathsIn(story.body)]) }));
  const named = new Map<string, number>();
  for (const { paths } of others) for (const path of paths) named.set(path, (named.get(path) ?? 0) + 1);
  const common = (path: string) => others.length >= MIN_FOR_COMMON && (named.get(path) ?? 0) * 2 > others.length;
  const wanted = [...pathsIn(storyText)].filter((path) => !common(path));
  if (!wanted.length) return null;
  let best: { story: ReturnType<typeof readStoryFiles>[number]; status: "merged" | "blocked"; at: string } | null = null;
  for (const { story, paths } of others) {
    const status = story.meta.status;
    if (status !== "merged" && status !== "blocked") continue;
    if (!wanted.some((path) => paths.has(path))) continue;
    const at = (status === "merged" ? story.meta.merged_at : story.meta.blocked_at) ?? "";
    if (!best || time(at) >= time(best.at)) best = { story, status, at };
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
// Not gated on memory: the arm is read without being written. Any failure only warns and gives nothing.
export function relatedForPlan(cwd: string | null, story: { id: string; path: string }): string[] | undefined {
  try {
    if (!repoRelatedStory(cwd)) return undefined;
    const init = initiativeOfStory(story);
    const found = relatedStory(init.dir, story.id, parseFrontmatter(readFileSync(story.path, "utf8")).body);
    if (!found) return undefined;
    // readArm picks the arm without writing `memory_arm`, so a repo with no memory keeps its stories out of the memory report.
    const shown = readArm(story.path, `${init.slug}/${story.id}`) === "memory";
    writeFrontmatter(story.path, { related_story: found.id, related_shown: String(shown) });
    return shown ? relatedLines(found) : undefined;
  } catch (error) {
    console.warn("orchestrator: related story failed", story.path, error);
    return undefined;
  }
}
