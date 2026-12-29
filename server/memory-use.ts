// Use tracking: which loaded notes a step made useless by reading the files they describe anyway.
// Pure apart from the flags.jsonl append: only node:fs and node:path, no Paseo imports.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";
import { MEMORY_DIR, noteId, type Flag, type Note } from "./memory";

// Ids of the loaded facts and decisions whose every described file (citation paths and `files`) is among
// `readPaths`. Read paths are absolute; the ones outside `worktree` are dropped. Areas are pointers and
// corrections do not appear in briefs, so neither is ever returned.
export function rereadNotes(notes: readonly Note[], loadedIds: readonly string[], readPaths: readonly string[], worktree: string): string[] {
  const read = new Set<string>();
  for (const path of readPaths) {
    const rel = isAbsolute(path) ? relative(worktree, path) : path;
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) read.add(rel);
  }
  return notes
    .filter((note) => note.type === "fact" || note.type === "decision")
    .filter((note) => loadedIds.includes(noteId(note)))
    .filter((note) => {
      const described = new Set([...note.citations.map((c) => c.path), ...note.files]);
      return described.size > 0 && [...described].every((path) => read.has(path));
    })
    .map(noteId);
}

export type RereadFlag = Flag & { story: string; step: string; started: string; at: string };

// Appends one `reread` flag per id to flags.jsonl, skipping an id already flagged for this
// (story, step, started), so the many turn ends of one step write one flag.
export function recordRereads({
  root,
  story,
  step,
  startedAt,
  ids,
  now = () => new Date(),
}: {
  root: string;
  story: string;
  step: string;
  startedAt: string;
  ids: readonly string[];
  now?: () => Date;
}) {
  if (!ids.length) return;
  const file = join(root, MEMORY_DIR, "flags.jsonl");
  const seen = new Set<string>();
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      try {
        const row = JSON.parse(line) as Partial<RereadFlag>;
        if (row.reason === "reread" && row.story === story && row.step === step && row.started === startedAt && row.note) seen.add(row.note);
      } catch {
        // not a flag row
      }
    }
  }
  const fresh = [...new Set(ids)].filter((id) => !seen.has(id));
  if (!fresh.length) return;
  mkdirSync(dirname(file), { recursive: true });
  const at = now().toISOString();
  appendFileSync(
    file,
    fresh.map((note) => `${JSON.stringify({ note, citation: "", reason: "reread", story, step, started: startedAt, at } satisfies RereadFlag)}\n`).join(""),
  );
}
