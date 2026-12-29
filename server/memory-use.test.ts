import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { noteId, type Note } from "./memory";
import { recordRereads, rereadNotes } from "./memory-use";

function note(over: Partial<Note>): Note {
  return {
    slug: "x",
    type: "fact",
    steps: [],
    area: "srv",
    files: [],
    citations: [],
    verified_at: null,
    last_used: null,
    status: "active",
    learned_in: [],
    supports: [],
    supersedes: [],
    superseded_by: [],
    globs: [],
    category: null,
    count: 0,
    evidence: [],
    extra: {},
    body: "A fact.\n",
    ...over,
  };
}

const worktree = "/work/tree";
const fact = note({
  slug: "f",
  files: ["b.ts"],
  citations: [{ path: "a.ts", from: 1, to: 2, hash: "abcd1234" }],
});
const loaded = [noteId(fact)];

test("a loaded fact is returned when every file it cites or lists was read", () => {
  assert.deepEqual(rereadNotes([fact], loaded, [`${worktree}/a.ts`, `${worktree}/b.ts`], worktree), [noteId(fact)]);
  // A decision counts the same way.
  const decision = note({ slug: "d", type: "decision", files: ["a.ts"] });
  assert.deepEqual(rereadNotes([decision], [noteId(decision)], [`${worktree}/a.ts`], worktree), [noteId(decision)]);
});

test("a partial read, a read outside the worktree or an unloaded note gets no flag", () => {
  // Positive control: the full read does flag.
  assert.deepEqual(rereadNotes([fact], loaded, [`${worktree}/a.ts`, `${worktree}/b.ts`], worktree), [noteId(fact)]);
  assert.deepEqual(rereadNotes([fact], loaded, [`${worktree}/a.ts`], worktree), []);
  assert.deepEqual(rereadNotes([fact], loaded, [`${worktree}/a.ts`, "/elsewhere/b.ts"], worktree), []);
  assert.deepEqual(rereadNotes([fact], [], [`${worktree}/a.ts`, `${worktree}/b.ts`], worktree), []);
});

test("areas, corrections and notes with no files are never returned", () => {
  const area = note({ slug: "srv", type: "area", files: ["a.ts"], globs: ["a.ts"] });
  const correction = note({ slug: "c", type: "correction", category: "testing", files: ["a.ts"] });
  const bare = note({ slug: "bare" });
  const all = [area, correction, bare];
  assert.deepEqual(rereadNotes(all, all.map(noteId), [`${worktree}/a.ts`], worktree), []);
});

const flagsFile = (root: string) => join(root, ".harness", "memory", "flags.jsonl");
const rows = (root: string) =>
  readFileSync(flagsFile(root), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

test("recordRereads appends one reread flag per note, once per story, step and start", () => {
  const root = mkdtempSync(join(tmpdir(), "memory-use-"));
  const at = new Date("2026-12-29T10:00:00Z");
  const base = { root, story: "init/s1", step: "implement", startedAt: "2026-12-29T09:00:00Z", now: () => at };
  recordRereads({ ...base, ids: ["notes/f"] });
  assert.deepEqual(rows(root), [
    { note: "notes/f", citation: "", reason: "reread", story: "init/s1", step: "implement", started: "2026-12-29T09:00:00Z", at: at.toISOString() },
  ]);
  // Another turn end of the same step adds nothing.
  recordRereads({ ...base, ids: ["notes/f"] });
  assert.equal(rows(root).length, 1);
  // A new step start, or another note, does.
  recordRereads({ ...base, startedAt: "2026-12-29T11:00:00Z", ids: ["notes/f"] });
  recordRereads({ ...base, ids: ["notes/g"] });
  assert.equal(rows(root).length, 3);
});

test("recordRereads writes nothing without ids", () => {
  const root = mkdtempSync(join(tmpdir(), "memory-use-"));
  recordRereads({ root, story: "s", step: "plan", startedAt: "t", ids: [] });
  assert.equal(existsSync(flagsFile(root)), false);
});
