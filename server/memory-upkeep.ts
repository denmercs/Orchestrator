// Memory upkeep at merge: re-verify what notes cite, apply flags and reports, stamp use, expire the unused.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readSection } from "../shared/story-method";
import { frontmatter } from "./harness-layout";
import { citationHash, MEMORY_DIR, noteId, readMemory, writeNote, type Flag, type Note } from "./memory";
import { changedPaths } from "./second-review";

export type NoteChange = {
  note: Note;
  why: "verified" | "recited" | "unverified" | "flagged" | "reported" | "used" | "expired";
};

export type UpkeepInput = {
  notes: Note[];
  /** Merged paths and their text on the merged head; null when the file was deleted. */
  files: Record<string, string | null>;
  diff: string[];
  /** Note ids the story's briefs loaded. */
  loaded: string[];
  flags: Flag[];
  reports: string[];
  mergedCount: number;
  now: string;
};

// Merges without a use after which a note expires (decision d6).
const EXPIRY_MERGES = 25;

type Why = NoteChange["why"];

// Re-checks what a note cites against the merged files. Returns the citations as they now stand;
// `ok` false when the note can no longer be trusted. `touched` says whether any cited path was in the diff.
function recheck(note: Note, input: UpkeepInput): { citations: Note["citations"]; touched: boolean; ok: boolean } {
  const inDiff = (path: string) => input.diff.includes(path);
  const citations: Note["citations"] = [];
  let touched = false;
  let ok = true;
  for (const c of note.citations) {
    if (!inDiff(c.path)) {
      citations.push(c);
      continue;
    }
    touched = true;
    const body = input.files[c.path] ?? null;
    if (body === null) {
      ok = false;
      citations.push(c);
      continue;
    }
    const lines = body.split("\n");
    const size = c.to - c.from + 1;
    if (c.to <= lines.length && citationHash(lines.slice(c.from - 1, c.to)) === c.hash) {
      citations.push(c);
      continue;
    }
    const starts: number[] = [];
    for (let at = 0; at + size <= lines.length; at++) if (citationHash(lines.slice(at, at + size)) === c.hash) starts.push(at + 1);
    if (starts.length === 1) {
      citations.push({ ...c, from: starts[0], to: starts[0] + size - 1 });
    } else {
      ok = false;
      citations.push(c);
    }
  }
  if (note.citations.length === 0) {
    for (const f of note.files) {
      if (!inDiff(f)) continue;
      touched = true;
      if ((input.files[f] ?? null) === null) ok = false;
    }
  }
  return { citations, touched, ok };
}

const firstBodyLine = (note: Note) => note.body.split("\n").find((l) => l.trim() !== "")?.trim() ?? note.slug;

// A report says a loaded note was wrong: it starts with the note's first line (first 60 chars) or names its id or slug.
function reported(note: Note, reports: string[]): boolean {
  const lead = firstBodyLine(note).slice(0, 60);
  return reports.some((r) => {
    const text = r.replace(/^\s*[-*]\s+/, "").trim();
    return text.startsWith(lead) || text.includes(noteId(note)) || text.includes(note.slug);
  });
}

export function upkeep(input: UpkeepInput): NoteChange[] {
  const changes: NoteChange[] = [];
  for (const before of input.notes) {
    if (before.status === "superseded" || before.status === "expired") continue;
    const next: Note = { ...before, extra: { ...before.extra } };
    let why: Why | null = null;
    const check = recheck(before, input);
    if (check.touched && before.status !== "unverified") {
      if (check.ok) {
        const moved = check.citations.some((c, i) => c.from !== before.citations[i].from);
        next.citations = check.citations;
        next.verified_at = input.now;
        why = moved ? "recited" : "verified";
      } else {
        next.status = "unverified";
        next.verified_at = null;
        why = "unverified";
      }
    }
    const id = noteId(before);
    const loaded = input.loaded.includes(id);
    if (input.flags.some((f) => f.note === id)) {
      next.status = "unverified";
      next.verified_at = null;
      why = "flagged";
    } else if (loaded && reported(before, input.reports)) {
      next.status = "unverified";
      next.verified_at = null;
      why = "reported";
    }
    const exempt = before.type === "correction" || before.status === "candidate";
    const stampedAt = Number(before.extra.last_used_merge);
    if (loaded || check.touched) {
      next.last_used = input.now;
      next.extra.last_used_merge = String(input.mergedCount);
      why ??= "used";
    } else if (!exempt && !Number.isFinite(stampedAt)) {
      next.extra.last_used_merge = String(input.mergedCount);
      why ??= "used";
    } else if (!exempt && input.mergedCount - stampedAt >= EXPIRY_MERGES) {
      next.status = "expired";
      why = "expired";
    }
    if (why !== null && JSON.stringify(next) !== JSON.stringify(before)) changes.push({ note: next, why });
  }
  return changes;
}

export type MergeUpkeepInput = {
  root: string;
  /** The story's checkout, still on disk; null when it has none. */
  worktree: string | null;
  story: string;
  storyFile: string;
  base: string;
  now: string;
  /** Re-seeds code-derived notes from the worktree HEAD before upkeep reads memory. */
  refresh?: (worktree: string) => Promise<unknown>;
  diffPaths?: (worktree: string, base: string) => string[];
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const readLines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

// The merge-time pass for one story, against its worktree. Never throws: every failure is a warning, and a
// story already in merges.jsonl (or without a worktree) is skipped so a second tick changes nothing.
export async function mergeUpkeep(input: MergeUpkeepInput): Promise<{ warnings: string[]; changed: NoteChange[] }> {
  const { root, worktree, story, storyFile, base, now, refresh, diffPaths = changedPaths } = input;
  const warnings: string[] = [];
  if (worktree === null) return { warnings: ["memory upkeep skipped: the story has no worktree"], changed: [] };
  let mergedCount: number;
  try {
    const log = join(root, MEMORY_DIR, "merges.jsonl");
    const seen = readLines(log).some((line) => {
      try {
        return (JSON.parse(line) as { story?: string }).story === story;
      } catch {
        return false;
      }
    });
    if (seen) return { warnings, changed: [] };
    mkdirSync(dirname(log), { recursive: true });
    appendFileSync(log, `${JSON.stringify({ story, at: now })}\n`);
    mergedCount = readLines(log).length;
  } catch (error) {
    return { warnings: [`memory upkeep: merge log failed: ${message(error)}`], changed: [] };
  }
  if (refresh) {
    try {
      await refresh(worktree);
    } catch (error) {
      warnings.push(`memory refresh failed: ${message(error)}`);
    }
  }
  try {
    const memory = readMemory(root);
    const notes = [...memory.areas, ...memory.notes];
    const diff = diffPaths(worktree, base);
    const cited = new Set(notes.flatMap((n) => [...n.citations.map((c) => c.path), ...n.files]));
    const files: Record<string, string | null> = {};
    for (const path of diff) {
      if (!cited.has(path)) continue;
      const file = join(worktree, path);
      files[path] = existsSync(file) ? readFileSync(file, "utf8") : null;
    }
    const loaded = (frontmatter(readFileSync(storyFile, "utf8")).memory_loaded ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    const flagsFile = join(root, MEMORY_DIR, "flags.jsonl");
    const flagLines = readLines(flagsFile);
    const flagStory = (line: string) => {
      try {
        return (JSON.parse(line) as { story?: string }).story;
      } catch {
        return undefined;
      }
    };
    const flags = flagLines.filter((l) => flagStory(l) === story).map((l) => JSON.parse(l) as Flag);
    const stateFile = join(worktree, ".harness", "state.md");
    const state = existsSync(stateFile) ? readFileSync(stateFile, "utf8") : "";
    const reports = readSection(state, "Memory reports")
      .split("\n")
      .filter((l) => /^\s*[-*]\s+\S/.test(l))
      .map((l) => l.replace(/^\s*[-*]\s+/, "").trim());

    const changed = upkeep({ notes, files, diff, loaded, flags, reports, mergedCount, now });
    for (const change of changed) writeNote(root, change.note);
    // This story's flags are handled; other stories' stay.
    if (flagLines.some((l) => flagStory(l) === story)) {
      const rest = flagLines.filter((l) => flagStory(l) !== story);
      writeFileSync(flagsFile, rest.length > 0 ? `${rest.join("\n")}\n` : "");
    }
    return { warnings, changed };
  } catch (error) {
    return { warnings: [...warnings, `memory upkeep failed: ${message(error)}`], changed: [] };
  }
}
