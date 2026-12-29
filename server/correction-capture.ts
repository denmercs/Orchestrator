// Captures a merged story's mistakes as `candidate` correction notes: gather the mechanical observations,
// file them through the cheap model, keep only filings that pass the phrase format, and write or count up the notes.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readSection } from "../shared/story-method";
import {
  type AreaGlobs,
  type Classify,
  type Filing,
  type Observation,
  canonicalFiling,
  fileObservations,
  pathsIn,
  planCorrectionObservations,
  reviewFindingObservations,
  slugOf,
  storyObservations,
} from "./corrections";
import { readMemory, writeNote } from "./memory";
import { emptyNote } from "./repo-facts";

// The cost cap for filing one story's observations, USD.
export const CAPTURE_COST_CAP = 0.05;

export type CaptureOptions = {
  /** The repo's main checkout: where `.harness/memory/` lives. */
  root: string;
  story: { id: string; path: string };
  /** The story's worktree, or null/undefined when it is gone: only the story file is read then. */
  worktree?: string | null;
  prUrl: string;
  classify: Classify;
  /** Runs `git <args>` in `cwd` and returns stdout; throws on a non-zero exit. */
  git: (args: string[], cwd: string) => string;
  log: (line: string) => void;
};

const readIfPresent = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

// `.harness/state.md` at the first branch commit whose `## Status` is `plan-done`, or null.
function approvedPlan(worktree: string, git: CaptureOptions["git"]): string | null {
  const base = ["origin/main", "main"].map((ref) => {
    try {
      return git(["merge-base", ref, "HEAD"], worktree).trim();
    } catch {
      return "";
    }
  }).find(Boolean);
  if (!base) return null;
  const shas = git(["log", "--reverse", "--format=%H", `${base}..HEAD`, "--", ".harness/state.md"], worktree).split("\n").filter(Boolean);
  for (const sha of shas) {
    const text = git(["show", `${sha}:.harness/state.md`], worktree);
    if (readSection(text, "Status").trim().split("\n")[0]?.trim().replace(/^`|`$/g, "").toLowerCase() === "plan-done") return readSection(text, "Plan");
  }
  return null;
}

// Files the story's observations and writes one `candidate` note per (category, area, phrase). An existing note with the
// same category, area and phrase is counted up, not overwritten. Returns how many notes were written or updated.
export async function captureCorrections(options: CaptureOptions): Promise<number> {
  const { root, story, worktree, prUrl, classify, git, log } = options;
  const context = { story: story.id, date: new Date().toISOString(), link: prUrl };
  const observations: Observation[] = storyObservations(readIfPresent(story.path), context);
  if (worktree && existsSync(worktree)) {
    const state = readIfPresent(join(worktree, ".harness/state.md"));
    observations.push(...reviewFindingObservations(state, context));
    try {
      const approved = approvedPlan(worktree, git);
      if (approved === null) log("no plan-done commit found: plan corrections skipped");
      else observations.push(...planCorrectionObservations(approved, readSection(state, "Plan"), context));
    } catch (error) {
      log(`plan corrections skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    log("no worktree: captured from the story file alone");
  }
  if (observations.length === 0) return 0;

  const memory = readMemory(root);
  const areas: AreaGlobs[] = memory.areas.map((a) => ({ id: a.slug, globs: a.globs }));
  const result = await fileObservations(observations, { cache: {}, classify, costCap: CAPTURE_COST_CAP, areas, log });
  const byId = new Map(observations.map((o) => [o.id, o]));

  const groups = new Map<string, { filing: Filing; observations: Observation[] }>();
  for (const raw of result.filed) {
    const filing = canonicalFiling(raw);
    const obs = byId.get(raw.id);
    if (!filing || !obs) {
      log(`dropped ${raw.id}: phrase "${raw.phrase}" breaks the format`);
      continue;
    }
    const key = JSON.stringify([filing.category, filing.area, filing.phrase]);
    const group = groups.get(key) ?? { filing, observations: [] };
    group.observations.push(obs);
    groups.set(key, group);
  }

  const union = (...lists: string[][]) => [...new Set(lists.flat())];
  const asList = (value: string | string[] | undefined) => (Array.isArray(value) ? value : value ? [value] : []);
  let written = 0;
  for (const { filing, observations: obs } of groups.values()) {
    const sources = obs.map((o) => o.source);
    const files = obs.flatMap((o) => pathsIn(o.text).map((p) => p.replace(/:\d+$/, "")));
    const existing = memory.notes.find(
      (n) => n.type === "correction" && n.category === filing.category && n.area === filing.area && n.body.split("\n")[0].trim() === filing.phrase,
    );
    if (existing) {
      existing.count += obs.length;
      existing.extra.sources = [...asList(existing.extra.sources), ...sources];
      existing.learned_in = union(existing.learned_in, [story.id]);
      existing.evidence = union(existing.evidence, [prUrl]);
      existing.files = union(existing.files, files);
      writeNote(root, existing);
    } else {
      const stem = slugOf(filing.phrase);
      const taken = new Set(memory.notes.filter((n) => n.category === filing.category).map((n) => n.slug));
      let slug = stem;
      for (let n = 2; taken.has(slug); n++) slug = `${stem}-${n}`;
      const note = emptyNote(slug, "correction", context.date.slice(0, 10));
      note.status = "candidate";
      note.area = filing.area;
      note.category = filing.category;
      note.count = obs.length;
      note.evidence = [prUrl];
      note.learned_in = [story.id];
      note.files = union(files);
      note.extra.sources = sources;
      note.body = `${filing.phrase}\n`;
      writeNote(root, note);
      memory.notes.push(note);
    }
    written++;
  }
  return written;
}
