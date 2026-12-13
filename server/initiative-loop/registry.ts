import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { storyKey } from "../factory-layout";
import { phaseLabel } from "../../shared/orchestration";
import { PHASES_DIR, dirsIn, initiativeLoopState, initiativesDir, readStoryFiles } from "../harness-layout";
import { type StoryFile, type StoryRef, type Initiative, KIND, SLUG, ACTIVE, PERMISSION, phaseDirs, phaseMeta, isMerged, todoStories, readText } from "./common";
import { phaseAccepted } from "../phase-acceptance";
import type { LoopContext } from "./context";

export function readRegistry(file: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readText(file) || "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function register(file: string, root: string) {
  const repos = readRegistry(file);
  if (repos.includes(root)) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify([...repos, root], null, 2), "utf8");
}

export function initiativeAt(repo: string, slug: string): Initiative {
  const root = resolve(repo);
  if (!SLUG.test(slug)) throw new Error(`${slug} is not an initiative.`);
  const dir = join(initiativesDir(root), slug);
  if (!existsSync(join(dir, "initiative.md"))) throw new Error(`${slug} is not an initiative in ${root}.`);
  return { root, slug, dir };
}

// The first phase with unmerged work. A phase with no stories stops the loop there: it isn't planned yet.
export function activePhase(init: Initiative): { phaseDir: string | null; reason: string; done: boolean } {
  const dirs = phaseDirs(init);
  if (dirs.length === 0) return { phaseDir: null, reason: "the initiative has no phases yet", done: false };
  for (const phaseDir of dirs) {
    const stories = readStoryFiles(phaseDir);
    const label = phaseLabel(phaseMeta(phaseDir).phase ?? "");
    if (stories.length === 0) {
      return { phaseDir: null, reason: `${label} has no stories yet; plan its architecture first`, done: false };
    }
    if (!phaseAccepted(phaseDir)) return { phaseDir, reason: "", done: false };
  }
  return { phaseDir: null, reason: "every phase is merged", done: true };
}

// Whether `hold: true` is set in the phase's phase.md: the loop starts nothing in a held phase.
export function phaseHeld(phaseDir: string) {
  if (phaseMeta(phaseDir).hold?.trim().toLowerCase() === "true") return true;
  // Legacy form: every todo story has `blocked_by`.
  const todo = todoStories(phaseDir);
  return todo.length > 0 && todo.every((story) => Boolean(story.meta.blocked_by));
}

// The one `blocked_by` value that older holds wrote. Release clears only this; any other value is a real dependency.
export const LEGACY_HOLD = "hold";


// The stories `advance` may start now: todo, not held, not blocked, every dependency merged, and not owned
// by the factory. One filter so the loop, the board and the confirms agree on what "ready" means.
// `releasing` also counts a story held by the legacy marker, as it will be once its phase is released.
export function readyStories(init: Initiative, phaseDir: string, owned: Set<string> = new Set(), releasing = false): StoryFile[] {
  const merged = new Set(phaseDirs(init).flatMap((dir) => readStoryFiles(dir).filter(isMerged).map((story) => story.id)));
  return readStoryFiles(phaseDir).filter(
    (story) =>
      !owned.has(storyKey(story.path)) &&
      (story.meta.status || "todo") === "todo" &&
      story.meta.hold?.trim().toLowerCase() !== "true" &&
      (!story.meta.blocked_by || (releasing && story.meta.blocked_by.trim() === LEGACY_HOLD)) &&
      (story.meta.depends_on ?? "").split(",").map((id) => id.trim()).filter(Boolean).every((id) => merged.has(id)),
  );
}

// One owner per story: a story a factory slice names belongs to the factory tick, and the loop never acts on it.
// A factory that can't be read adopts nothing, so it can't fail a sweep.
export async function adoptedSet(ctx: LoopContext, init: Initiative) {
  try {
    return await ctx.readAdopted(init);
  } catch (error) {
    console.warn("orchestrator: initiative loop couldn't read the factory", init.slug, error);
    return new Set<string>();
  }
}
export async function adopted(ctx: LoopContext, init: Initiative, story: StoryFile, set?: Set<string>) {
  return (set ?? (await adoptedSet(ctx, init))).has(storyKey(story.path));
}

// The story a loop agent's labels point at, or null when it is gone.
export function labelledStory(labels: Record<string, string>) {
  if (labels.kind !== KIND || !labels["loop-repo"] || !labels["loop-initiative"]) return null;
  let init: Initiative;
  try {
    init = initiativeAt(labels["loop-repo"], labels["loop-initiative"]);
  } catch {
    return null;
  }
  const phaseDir = join(init.dir, PHASES_DIR, labels["loop-phase"] ?? "");
  const story = readStoryFiles(phaseDir).find((item) => item.id === labels["loop-story"]);
  return story ? { init, phaseDir, story } : null;
}

// A story by its id in any phase of the initiative, with both, or null when either isn't there.
export function locateStory(input: StoryRef) {
  let init: Initiative;
  try {
    init = initiativeAt(input.repo, input.initiative);
  } catch {
    return null;
  }
  for (const phaseDir of phaseDirs(init)) {
    const story = readStoryFiles(phaseDir).find((item) => item.id === input.storyId);
    if (story) return { init, phaseDir, story };
  }
  return null;
}

export const findStory = (input: StoryRef) => locateStory(input)?.story ?? null;

// The initiatives whose loop is on, across the registered repos.
export function loopOnInitiatives(ctx: LoopContext): Initiative[] {
  const found: Initiative[] = [];
  for (const root of readRegistry(ctx.registryFile)) {
    for (const slug of dirsIn(initiativesDir(root))) {
      try {
        const init = initiativeAt(root, slug);
        if (initiativeLoopState(init.dir) === "on") found.push(init);
      } catch {
        // An unreadable initiative is the tick's to report.
      }
    }
  }
  return found;
}

// The ready stories in a phase that fit the free slots under `limit`; `releasing` also counts legacy-held ones.
export async function startable(ctx: LoopContext, init: Initiative, phaseDir: string, limit: number, releasing: boolean): Promise<string[]> {
  const mine = await adoptedSet(ctx, init);
  const inFlight = readStoryFiles(phaseDir).filter(
    (story) => !mine.has(storyKey(story.path)) && (ACTIVE.has(story.meta.status ?? "") || story.meta.waiting_on === PERMISSION),
  ).length;
  return readyStories(init, phaseDir, mine, releasing).slice(0, Math.max(0, limit - inFlight)).map((story) => story.id);
}
