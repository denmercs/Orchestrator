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
import { type Match, type MatchBucket, activate, asList, matchKey, pickMatch, pruneCandidates } from "./correction-dedupe";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { type Note, noteId, readMemory, writeNote } from "./memory";
import { emptyNote } from "./repo-facts";

// The cost cap for filing one story's observations, USD.
export const CAPTURE_COST_CAP = 0.05;
// What the one near-duplicate call may cost at most; it runs only when filing left this much of the cap.
export const MATCH_RESERVE_USD = 0.01;

export type CaptureOptions = {
  /** The repo's main checkout: where `.harness/memory/` lives. */
  root: string;
  story: { id: string; path: string };
  /** The story's worktree, or null/undefined when it is gone: only the story file is read then. */
  worktree?: string | null;
  prUrl: string;
  classify: Classify;
  /** Finds which existing phrase in a bucket a new phrase repeats. Without it, nothing merges by meaning. */
  match?: Match;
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
// same category, area and phrase is counted up, not overwritten.
// A new phrase that means the same as a note in its bucket is counted up too (one cheap-model call per capture).
// A candidate turns `active` at 3 mentions, or 2 when every source is mechanical.
// An area keeps at most 5 candidates; the weakest are set to `expired`.
// Returns how many notes were written or updated.
export async function captureCorrections(options: CaptureOptions): Promise<number> {
  const { root, story, worktree, prUrl, classify, match, git, log } = options;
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
  const phraseOf = (n: Note) => n.body.split("\n")[0].trim();
  // A promoted correction (superseded) is gone from memory: a repeat of its phrase starts a fresh candidate.
  const live = (n: Note) => n.type === "correction" && n.status !== "expired" && n.status !== "superseded";
  const sameBucket = (n: Note, filing: Filing) => live(n) && n.category === filing.category && n.area === filing.area;
  const today = context.date.slice(0, 10);

  // One call for every new group whose bucket already holds a note with another phrase.
  const merged = new Map<string, string>();
  if (match) {
    const buckets = new Map<string, MatchBucket>();
    for (const { filing } of groups.values()) {
      const existing = memory.notes.filter((n) => sameBucket(n, filing)).map(phraseOf);
      if (existing.length === 0 || existing.includes(filing.phrase)) continue;
      const key = JSON.stringify([filing.category, filing.area]);
      const bucket = buckets.get(key) ?? { category: filing.category, area: filing.area, phrases: [], existing: [...new Set(existing)] };
      bucket.phrases.push(filing.phrase);
      buckets.set(key, bucket);
    }
    if (buckets.size > 0) {
      const left = CAPTURE_COST_CAP - result.spentUsd;
      if (left < MATCH_RESERVE_USD) {
        log(`match skipped: $${Math.max(left, 0).toFixed(4)} of the cap left, a call could cost $${MATCH_RESERVE_USD.toFixed(4)}`);
      } else {
        try {
          const answer = await match([...buckets.values()]);
          log(`match spent $${answer.costUsd.toFixed(4)}`);
          for (const bucket of buckets.values()) {
            for (const phrase of bucket.phrases) {
              const picked = pickMatch(bucket, answer.matches[matchKey(bucket.category, bucket.area, phrase)]);
              if (picked) merged.set(matchKey(bucket.category, bucket.area, phrase), picked);
            }
          }
        } catch (error) {
          const spent = (error as { costUsd?: number }).costUsd;
          log(`match failed${typeof spent === "number" ? ` (spent $${spent.toFixed(4)})` : ""}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  const touched = new Set<string | null>();
  // Notes the story loaded or held in Plan: a Review finding that counts one up means the mistake recurred.
  const storyMeta = frontmatter(readIfPresent(story.path));
  const ids = (value: string | undefined) => (value ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  const listed = new Set([...ids(storyMeta.loaded_corrections), ...ids(storyMeta.held_corrections)]);
  const recurred: string[] = [];
  const counted = new Set<Note>();
  let written = 0;
  for (const { filing, observations: obs } of groups.values()) {
    const sources = obs.map((o) => o.source);
    const files = obs.flatMap((o) => pathsIn(o.text).map((p) => p.replace(/:\d+$/, "")));
    const phrase = merged.get(matchKey(filing.category, filing.area, filing.phrase)) ?? filing.phrase;
    const existing = memory.notes.find((n) => sameBucket(n, filing) && phraseOf(n) === phrase);
    touched.add(filing.area);
    if (existing) {
      existing.count += obs.length;
      existing.extra.sources = [...asList(existing.extra.sources), ...sources];
      existing.learned_in = union(existing.learned_in, [story.id]);
      existing.evidence = union(existing.evidence, [prUrl]);
      existing.files = union(existing.files, files);
      activate(existing, today);
      counted.add(existing);
      if (obs.some((o) => o.source === "review-finding") && listed.has(noteId(existing))) recurred.push(noteId(existing));
    } else {
      const stem = slugOf(filing.phrase);
      const taken = new Set(memory.notes.filter((n) => n.category === filing.category).map((n) => n.slug));
      let slug = stem;
      for (let n = 2; taken.has(slug); n++) slug = `${stem}-${n}`;
      const note = emptyNote(slug, "correction", today);
      note.status = "candidate";
      note.area = filing.area;
      note.category = filing.category;
      note.count = obs.length;
      note.evidence = [prUrl];
      note.learned_in = [story.id];
      note.files = union(files);
      note.extra.sources = sources;
      note.body = `${filing.phrase}\n`;
      activate(note, today);
      memory.notes.push(note);
      counted.add(note);
    }
    written++;
  }

  // A full area drops its weakest candidates; the expired notes stay on disk.
  for (const area of touched) {
    for (const note of pruneCandidates(memory.notes, area)) {
      note.status = "expired";
      counted.add(note);
      log(`expired "${phraseOf(note)}": more than 5 candidates in ${area ?? "no area"}`);
    }
  }
  for (const note of counted) writeNote(root, note);
  if (recurred.length > 0) writeFrontmatter(story.path, { recurred_corrections: union(ids(storyMeta.recurred_corrections), recurred).join(", ") });
  return written;
}
