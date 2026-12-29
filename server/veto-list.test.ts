import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { shouldActivate } from "./correction-dedupe";
import { parseNote, writeNote, type Note } from "./memory";
import { readVetoList, vetoCorrection, vetoItems } from "./veto-list";

const TODAY = "2026-12-29";

function correction(slug: string, extra: Note["extra"] = {}, rest: Partial<Note> = {}): Note {
  return {
    slug,
    type: "correction",
    steps: [],
    area: "server",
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
    category: "testing",
    count: 3,
    evidence: [],
    extra,
    body: `Phrase of ${slug}\n`,
    ...rest,
  };
}

const ids = (notes: Note[]) => vetoItems("/repo", notes, TODAY).map((i) => `${i.id}:${i.kind}`);

test("an activation 0-6 days old is listed and one 7 days old is not", () => {
  // Arrange: stamps on today, 6 days ago (last day in), 7 days ago (first day out)
  const notes = [
    correction("today", { activated_at: "2026-12-29" }),
    correction("edge-in", { activated_at: "2026-12-23" }),
    correction("edge-out", { activated_at: "2026-12-22" }),
  ];
  // Act + Assert
  assert.deepEqual(ids(notes), ["corrections/testing/today:activated", "corrections/testing/edge-in:activated"]);
});

test("rewrites and promotions are listed with their kind", () => {
  const notes = [correction("a", { rewritten_at: "2026-12-28" }), correction("b", { promoted_at: "2026-12-27" })];
  assert.deepEqual(ids(notes), ["corrections/testing/a:rewritten", "corrections/testing/b:promoted"]);
});

test("a note with two stamps in the window gives one row per stamp", () => {
  const notes = [correction("a", { activated_at: "2026-12-26", promoted_at: "2026-12-28" })];
  assert.deepEqual(ids(notes), ["corrections/testing/a:promoted", "corrections/testing/a:activated"]);
});

test("vetoed, expired, fact and decision notes are left out", () => {
  const stamp = { activated_at: "2026-12-28" };
  const notes = [
    correction("vetoed", { ...stamp, vetoed: "2026-12-28" }),
    correction("expired", stamp, { status: "expired" }),
    correction("fact", stamp, { type: "fact", category: null }),
    correction("decision", stamp, { type: "decision", category: null }),
    correction("kept", stamp),
  ];
  assert.deepEqual(ids(notes), ["corrections/testing/kept:activated"]);
});

test("rows are sorted newest first and carry the note's fields", () => {
  const notes = [
    correction("old", { activated_at: "2026-12-24" }),
    correction("new", { activated_at: "2026-12-29" }, { area: null, count: 4 }),
  ];
  const items = vetoItems("/repo", notes, TODAY);
  assert.deepEqual(
    items.map((i) => i.id),
    ["corrections/testing/new", "corrections/testing/old"],
  );
  assert.deepEqual(items[0], {
    repo: "/repo",
    id: "corrections/testing/new",
    kind: "activated",
    category: "testing",
    area: null,
    phrase: "Phrase of new",
    count: 4,
    at: "2026-12-29",
  });
});

// ---- on disk ----

const made: string[] = [];
const repoWith = (notes: Note[]) => {
  const root = mkdtempSync(join(tmpdir(), "veto-list-"));
  made.push(root);
  for (const note of notes) writeNote(root, note);
  return root;
};
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const read = (root: string, id: string) => parseNote(readFileSync(join(root, ".harness", "memory", `${id}.md`), "utf8"), "x");

test("readVetoList reads every repo and skips one without memory", () => {
  const a = repoWith([correction("one", { activated_at: "2026-12-27" })]);
  const b = repoWith([correction("two", { activated_at: "2026-12-28" })]);
  const none = mkdtempSync(join(tmpdir(), "veto-list-empty-"));
  made.push(none);
  const items = readVetoList([a, none, b], TODAY);
  assert.deepEqual(items.map((i) => [i.repo, i.id]), [
    [b, "corrections/testing/two"],
    [a, "corrections/testing/one"],
  ]);
});

test("vetoCorrection writes vetoed, keeps the other fields, and the note drops off the list", () => {
  const note = correction("noisy", { activated_at: "2026-12-28", sources: ["finding"] }, { count: 4, evidence: ["e1", "e2"] });
  const root = repoWith([note]);
  const id = "corrections/testing/noisy";
  assert.equal(readVetoList([root], TODAY).length, 1);

  const result = vetoCorrection(root, id, TODAY);

  assert.deepEqual(result, { ok: true, error: null });
  const written = read(root, id);
  assert.equal(written.extra.vetoed, TODAY);
  assert.equal(written.status, "active");
  assert.equal(written.count, 4);
  assert.deepEqual(written.evidence, ["e1", "e2"]);
  assert.equal(written.extra.activated_at, "2026-12-28");
  assert.deepEqual(readVetoList([root], TODAY), []);
  assert.equal(shouldActivate(written), false);
});

test("vetoCorrection refuses an unknown id, a non-correction id and a path outside the memory folder", () => {
  const root = repoWith([correction("real", { activated_at: "2026-12-28" }), correction("fact", {}, { type: "fact", category: null })]);
  for (const id of ["corrections/testing/missing", "notes/fact", "../x", "corrections/../../x", "corrections/testing/../real"]) {
    const result = vetoCorrection(root, id, TODAY);
    assert.equal(result.ok, false, id);
    assert.match(result.error ?? "", /veto/i, id);
  }
  assert.equal(read(root, "corrections/testing/real").extra.vetoed, undefined);
});
