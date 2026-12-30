// Memory upkeep at merge: re-verify what notes cite, apply flags and reports, stamp use, expire the unused.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readSection } from "../shared/story-method";
import { frontmatter } from "./harness-layout";
import { writeMergeChanges, type DistillOptions } from "./memory-distill";
import { citationHash, MEMORY_DIR, noteId, readMemory, writeNote, type Flag, type Note } from "./memory";
import { changedPaths } from "./second-review";

export type NoteChange = {
  note: Note;
  why:
    | "verified"
    | "recited"
    | "unverified"
    | "flagged"
    | "reported"
    | "reread"
    | "used"
    | "expired"
    | "confirmed"
    | "rewritten"
    | "superseded"
    | "retired";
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

// Merges whose story re-read a loaded note's files anyway, after which the note expires: it is true, but it saves nothing.
const REREAD_EXPIRY = 3;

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
        // A candidate stays quarantined for Phase 3 activation; it only loses its verification.
        if (before.status !== "candidate") next.status = "unverified";
        next.verified_at = null;
        why = "unverified";
      }
    }
    const id = noteId(before);
    const loaded = input.loaded.includes(id);
    const flags = input.flags.filter((f) => f.note === id);
    if (flags.some((f) => f.reason !== "reread")) {
      next.status = "unverified";
      next.verified_at = null;
      why = "flagged";
    } else if (loaded && reported(before, input.reports)) {
      next.status = "unverified";
      next.verified_at = null;
      why = "reported";
    }
    // A reread flag does not make the note wrong, only useless: it keeps its status and a count goes up, once per merge.
    if (flags.some((f) => f.reason === "reread")) {
      const rereads = (Number(before.extra.rereads) || 0) + 1;
      next.extra.rereads = String(rereads);
      next.extra.reread_at = input.now;
      why ??= "reread";
      if (rereads >= REREAD_EXPIRY) {
        next.status = "expired";
        why = "expired";
      }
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

// What the story changed. After the PR merges, a fetch can put its head on `base`, so the merge base is HEAD and the
// diff against it is empty; then the merge commit's own diff against its first parent says what the story changed.
export function mergedPaths(worktree: string, base: string, mergeCommit?: string): string[] {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  const lines = (out: string) => out.split("\n").filter(Boolean);
  const head = git("rev-parse", "HEAD");
  if (mergeCommit && git("merge-base", base, "HEAD") === head) {
    try {
      return lines(git("diff", "--name-only", `${mergeCommit}^1`, mergeCommit));
    } catch {
      // the merge commit is not local: fall through to the plain diff
    }
  }
  return changedPaths(worktree, base);
}

// The merged diff as git prints it, picked the same way as `mergedPaths`. `args` go to `git diff` (e.g. `--numstat`).
export function mergedDiff(worktree: string, base: string, mergeCommit?: string, args: string[] = []): string {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const head = git("rev-parse", "HEAD").trim();
  const mergeBase = git("merge-base", base, "HEAD").trim();
  if (mergeCommit && mergeBase === head) {
    try {
      return git("diff", ...args, `${mergeCommit}^1`, mergeCommit);
    } catch {
      // the merge commit is not local: fall through to the plain diff
    }
  }
  return git("diff", ...args, mergeBase, "HEAD");
}

// What a merge hands the rewrite pass: the notes as upkeep left them, what the merge touched and the merged files.
export type MergeDistillInput = Pick<DistillOptions, "notes" | "diff" | "diffText" | "read" | "now" | "story" | "log">;

export type MergeUpkeepInput = {
  root: string;
  /** The story's checkout, still on disk; null when it has none. */
  worktree: string | null;
  story: string;
  storyFile: string;
  base: string;
  now: string;
  /** The PR's merge commit, when known: the diff falls back to it when `base` already holds the story's head. */
  mergeCommit?: string;
  /** Re-seeds code-derived notes from the worktree HEAD before upkeep reads memory. */
  refresh?: (worktree: string) => Promise<unknown>;
  diffPaths?: (worktree: string, base: string) => string[];
  /** Re-checks the notes upkeep left `unverified` (S18); its changes are written and listed in SUMMARY.md. */
  distill?: (input: MergeDistillInput) => Promise<NoteChange[]>;
  diffText?: (worktree: string, base: string) => string;
  log?: (line: string) => void;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const readLines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

// The merge-time pass for one story, against its worktree. Never throws: every failure is a warning, and a
// story already in merges.jsonl (or without a worktree) is skipped so a second tick changes nothing.
export async function mergeUpkeep(input: MergeUpkeepInput): Promise<{ warnings: string[]; changed: NoteChange[] }> {
  const { root, worktree, story, storyFile, base, now, mergeCommit, refresh, distill, log = () => {}, diffPaths = (w: string, b: string) => mergedPaths(w, b, mergeCommit), diffText = (w: string, b: string) => mergedDiff(w, b, mergeCommit) } = input;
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
    if (distill) {
      try {
        const after = readMemory(root);
        const distilled = await distill({
          notes: [...after.areas, ...after.notes],
          diff,
          diffText: diffText(worktree, base),
          read: (path) => {
            const file = join(worktree, path);
            return existsSync(file) ? readFileSync(file, "utf8") : null;
          },
          now,
          story,
          log,
        });
        for (const change of distilled) writeNote(root, change.note);
        changed.push(...distilled);
      } catch (error) {
        warnings.push(`memory distill failed: ${message(error)}`);
      }
    }
    writeMergeChanges(root, changed.filter((c) => c.why !== "used"), story);
    return { warnings, changed };
  } catch (error) {
    return { warnings: [...warnings, `memory upkeep failed: ${message(error)}`], changed: [] };
  }
}
