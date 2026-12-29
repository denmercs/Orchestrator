import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { Ask } from "./claude-cli";
import { unfence } from "./correction-classifier";
import { MAX_TOKENS, type AskModel } from "./corrections";
import { MEMORY_DIR, citationHash, globToRegExp, noteId, notePath, type Citation, type Note } from "./memory";
import type { NoteChange } from "./memory-upkeep";
import { emptyNote } from "./repo-facts";

// A citation as the model gives it: the lines it cites, quoted verbatim. Code turns it into a `Citation` with a hash.
export type CitedRange = { path: string; from: number; to: number; quote: string };

export type DistillAnswer =
  | { action: "confirm"; citations: CitedRange[] }
  | { action: "rewrite"; body: string; citations: CitedRange[] }
  | { action: "supersede"; slug: string; body: string; citations: CitedRange[] };

const isRange = (c: unknown): c is CitedRange => {
  const r = c as Partial<CitedRange> | null;
  return (
    typeof r?.path === "string" &&
    r.path !== "" &&
    !isAbsolute(r.path) &&
    !r.path.split(/[\\/]/).includes("..") &&
    typeof r.quote === "string" &&
    Number.isInteger(r.from) &&
    Number.isInteger(r.to)
  );
};

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

// Null for anything that is not one of the three answer shapes, so the note stays `unverified`.
export function parseAnswer(text: string): DistillAnswer | null {
  let raw: { action?: unknown; body?: unknown; slug?: unknown; citations?: unknown };
  try {
    raw = JSON.parse(unfence(text));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.citations) || raw.citations.length === 0 || !raw.citations.every(isRange)) return null;
  const citations = raw.citations as CitedRange[];
  if (raw.action === "confirm") return { action: "confirm", citations };
  if (raw.action === "rewrite" && nonEmpty(raw.body)) return { action: "rewrite", body: raw.body, citations };
  if (raw.action === "supersede" && nonEmpty(raw.body) && nonEmpty(raw.slug)) {
    return { action: "supersede", slug: raw.slug, body: raw.body, citations };
  }
  return null;
}

// Hash each range only when the file's lines from-to equal the quote (trimmed per line); one miss fails them all.
export function buildCitations(cites: CitedRange[], read: (path: string) => string | null): Citation[] | null {
  const out: Citation[] = [];
  for (const c of cites) {
    const text = read(c.path);
    if (text === null || c.from < 1 || c.to < c.from) return null;
    const lines = text.split("\n");
    if (c.to > lines.length) return null;
    const cited = lines.slice(c.from - 1, c.to);
    const quoted = c.quote.split("\n");
    if (cited.length !== quoted.length || cited.some((l, i) => l.trim() !== quoted[i].trim())) return null;
    out.push({ path: c.path, from: c.from, to: c.to, hash: citationHash(cited) });
  }
  return out;
}

// `-2`, `-3`, … until the id is free.
function freeSlug(note: Note, slug: string, existingIds: Set<string>): string {
  let out = slug;
  for (let n = 2; existingIds.has(noteId({ ...note, slug: out })); n++) out = `${slug}-${n}`;
  return out;
}

// The changes one answer makes to an `unverified` note; none when the answer is null, a citation fails the check,
// or a supersede slug is not one path segment. A rewrite keeps the note's links, use stamps and `vetoed`.
export function applyAnswer(
  note: Note,
  answer: DistillAnswer | null,
  opts: { read: (path: string) => string | null; now: string; story: string; existingIds: Set<string> },
): NoteChange[] {
  if (!answer) return [];
  const citations = buildCitations(answer.citations, opts.read);
  if (!citations) return [];
  const stamped = { ...note.extra, rewritten_at: opts.now };
  const verified: Note = { ...note, status: "active", citations, verified_at: opts.now, extra: stamped };
  if (answer.action === "confirm") return [{ note: verified, why: "confirmed" }];
  if (answer.action === "rewrite") return [{ note: { ...verified, body: answer.body }, why: "rewritten" }];

  try {
    notePath({ ...note, slug: answer.slug });
  } catch {
    return [];
  }
  const slug = freeSlug(note, answer.slug, opts.existingIds);
  const fresh: Note = {
    ...emptyNote(slug, note.type, opts.now),
    status: "active",
    area: note.area,
    steps: note.steps,
    citations,
    learned_in: [opts.story],
    supersedes: [noteId(note)],
    extra: { rewritten_at: opts.now },
    body: answer.body,
  };
  const old: Note = { ...note, status: "superseded", superseded_by: [...note.superseded_by, noteId(fresh)] };
  return [
    { note: fresh, why: "superseded" },
    { note: old, why: "retired" },
  ];
}

const SYSTEM = [
  "You re-check one project memory note against the code that has just changed. The note's citations no longer check out, so it is unverified.",
  "Read the note, the merged diff and the current text of each cited file. Answer with exactly one of:",
  "confirm: the note is still true as written.",
  "rewrite: the note is true in spirit but its wording is stale; give the corrected body.",
  "supersede: the note is now wrong and a different note replaces it; give a new slug (one path segment) and its body.",
  "Every answer cites the lines that prove it, each quoted verbatim from the current file.",
  'Answer with JSON only, no prose and no code fence, in one of these shapes: {"action":"confirm","citations":[{"path":"<file>","from":<line>,"to":<line>,"quote":"<those lines>"}]}, {"action":"rewrite","body":"<new body>","citations":[...]}, {"action":"supersede","slug":"<new-slug>","body":"<new body>","citations":[...]}',
].join("\n\n");

const PROMPT_FILE_CHARS = 20_000;
const cut = (text: string) => text.slice(0, PROMPT_FILE_CHARS);

export type DistillOptions = {
  notes: Note[];
  /** The paths the merge touched. */
  diff: string[];
  /** The merged diff as git prints it. */
  diffText: string;
  read: (path: string) => string | null;
  ask: Ask;
  model: AskModel;
  costCap: number;
  now: string;
  story: string;
  log: (line: string) => void;
};
export type DistillResult = { changed: NoteChange[]; spentUsd: number; stopped: "cap" | null };

function prompt(note: Note, diffText: string, read: (path: string) => string | null): string {
  const cited = [...new Set(note.citations.map((c) => c.path))];
  return [
    `note: ${noteId(note)}`,
    note.body.trim(),
    `citations: ${JSON.stringify(note.citations.map(({ path, from, to }) => ({ path, from, to })))}`,
    `merged diff:\n${cut(diffText)}`,
    ...cited.map((path) => `current ${path}:\n${cut(read(path) ?? "(missing)")}`),
  ].join("\n\n");
}

// Asks about each `unverified`, unvetoed fact or decision note in a touched area, in id order, and applies the answers.
// A bad reply or a failed call leaves the note as it was and the run goes on. Before each call, spent plus the worst case
// (prompt chars / 4 at the input price, plus MAX_TOKENS at the output price) must fit the cap, else the run stops.
export async function distillUnverified(options: DistillOptions): Promise<DistillResult> {
  const { ask, model, read, log } = options;
  const costCap = Number.isFinite(options.costCap) && options.costCap >= 0 ? options.costCap : 0;
  const touched = options.notes
    .filter((n) => n.type === "area")
    .filter((n) => n.globs.some((g) => options.diff.some((p) => globToRegExp(g).test(p))))
    .map((n) => n.slug);
  const existingIds = new Set(options.notes.map(noteId));
  const due = options.notes
    .filter((n) => (n.type === "fact" || n.type === "decision") && n.status === "unverified" && !n.extra.vetoed)
    .filter((n) => n.area !== null && touched.includes(n.area))
    .sort((a, b) => noteId(a).localeCompare(noteId(b)));

  log(`cost cap $${costCap.toFixed(2)}`);
  const changed: NoteChange[] = [];
  let spentUsd = 0;
  let stopped: DistillResult["stopped"] = null;
  for (const note of due) {
    const text = prompt(note, options.diffText, read);
    const worst = ((SYSTEM.length + text.length) / 4) * model.inputUsdPerToken + MAX_TOKENS * model.outputUsdPerToken;
    if (spentUsd + worst > costCap) {
      log(`stopped at cap: spent $${spentUsd.toFixed(4)}, next call could cost $${worst.toFixed(4)}`);
      stopped = "cap";
      break;
    }
    try {
      const reply = await ask(SYSTEM, text);
      spentUsd += reply.costUsd;
      const made = applyAnswer(note, parseAnswer(reply.text), { read, now: options.now, story: options.story, existingIds });
      if (made.length === 0) log(`kept ${noteId(note)} unverified: no usable answer`);
      for (const change of made) existingIds.add(noteId(change.note));
      changed.push(...made);
    } catch (error) {
      const cost = (error as { costUsd?: unknown } | null)?.costUsd;
      if (typeof cost === "number" && Number.isFinite(cost)) spentUsd += cost;
      log(`distill failed for ${noteId(note)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  log(`spent $${spentUsd.toFixed(4)}`);
  return { changed, spentUsd, stopped };
}

const MERGE_HEADING = "## Changed at last merge";
const cell = (text: string) => text.replace(/\s*\n\s*/g, " ").trim();

// The `## Changed at last merge` section of SUMMARY.md: one line per change with its kind, id, the first line of the body and the story.
export function renderMergeChanges(changes: NoteChange[], story: string): string {
  if (changes.length === 0) return `${MERGE_HEADING}\n\nNone this merge.\n`;
  const lines = changes.map(({ note, why }) => `- ${why}: ${noteId(note)}: ${cell(note.body.trim().split("\n")[0])} (${story})`);
  return [MERGE_HEADING, "", ...lines, ""].join("\n");
}

// Replaces the section in SUMMARY.md (appends it the first time) and keeps the rest; creates the file when it is missing.
export function writeMergeChanges(root: string, changes: NoteChange[], story: string): void {
  const file = join(root, MEMORY_DIR, "SUMMARY.md");
  const section = renderMergeChanges(changes, story);
  const old = existsSync(file) ? readFileSync(file, "utf8") : "";
  const existing = new RegExp(`^${MERGE_HEADING}[ \\t]*\\r?\\n[\\s\\S]*?(?=^##[ \\t]|(?![\\s\\S]))`, "m");
  const text = existing.test(old)
    ? `${old.replace(existing, () => `${section}\n`).trimEnd()}\n`
    : old === "" ? section : `${old.trimEnd()}\n\n${section}`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
