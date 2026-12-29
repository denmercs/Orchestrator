import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { shouldActivate } from "./correction-dedupe";
import { parseNote, writeNote, type Note } from "./memory";
import { readVetoList, utcToday, vetoCorrection, vetoItems } from "./veto-list";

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

test("the window holds across a month and year boundary", () => {
  // Arrange: today is 2027-01-02, so the window opens on 2026-12-27 (6 days back, over the year end)
  const notes = [correction("in", { activated_at: "2026-12-27" }), correction("out", { activated_at: "2026-12-26" })];
  // Act
  const listed = vetoItems("/repo", notes, "2027-01-02").map((i) => i.id);
  // Assert: a date-math slip across the boundary would move the edge
  assert.deepEqual(listed, ["corrections/testing/in"]);
});

test("today is the UTC day, so an evening stamp west of UTC is not in the future", () => {
  // Arrange: 7 pm US Central on 2026-12-29 is already 2026-12-30 in UTC, which is what capture stamps
  const evening = new Date("2026-12-30T01:00:00Z");
  // Act
  const today = utcToday(evening);
  // Assert: the stamp is listed rather than dropped as later than today
  assert.equal(today, "2026-12-30");
  assert.deepEqual(vetoItems("/repo", [correction("late", { activated_at: today })], today).length, 1);
});

test("rewrites and promotions are listed with their kind", () => {
  // Arrange + Act + Assert: both kinds come through, each named by its stamp
  const notes = [correction("a", { rewritten_at: "2026-12-28" }), correction("b", { promoted_at: "2026-12-27" })];
  assert.deepEqual(ids(notes), ["corrections/testing/a:rewritten", "corrections/testing/b:promoted"]);
});

test("a note with two stamps in the window gives one row per stamp", () => {
  // Arrange + Act + Assert: one note, two stamps, so two rows, the newer first
  const notes = [correction("a", { activated_at: "2026-12-26", promoted_at: "2026-12-28" })];
  assert.deepEqual(ids(notes), ["corrections/testing/a:promoted", "corrections/testing/a:activated"]);
});

test("vetoed, expired, fact and decision notes are left out", () => {
  // Arrange: every note is stamped in the window, so only its own state can keep it off the list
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

test("a fact or decision rewritten in the window is listed with an empty category, an unstamped one is not", () => {
  // Arrange: model rewrites stamp `rewritten_at` on facts and decisions; the unstamped fact and the stale one stay off
  const model = { type: "fact", category: null } as const;
  const notes = [
    correction("fact-new", { rewritten_at: "2026-12-28" }, model),
    correction("dec-new", { rewritten_at: "2026-12-27" }, { ...model, type: "decision" }),
    correction("fact-plain", {}, model),
    correction("fact-old", { rewritten_at: "2026-12-01" }, model),
  ];
  // Act
  const items = vetoItems("/repo", notes, TODAY);
  // Assert
  assert.deepEqual(items.map((i) => `${i.id}:${i.kind}:${JSON.stringify(i.category)}`), [
    'notes/fact-new:rewritten:""',
    'decisions/dec-new:rewritten:""',
  ]);
});

test("rows are sorted newest first and carry the note's fields", () => {
  // Arrange: older note first, so the order must come from the sort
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
after(() => made.forEach((dir) => { rmSync(dir, { recursive: true, force: true }); }));

const read = (root: string, id: string) => parseNote(readFileSync(join(root, ".harness", "memory", `${id}.md`), "utf8"), "x");

test("readVetoList reads every repo and skips one without memory", () => {
  // Arrange: two repos with notes and one with no memory folder
  const a = repoWith([correction("one", { activated_at: "2026-12-27" })]);
  const b = repoWith([correction("two", { activated_at: "2026-12-28" })]);
  const none = mkdtempSync(join(tmpdir(), "veto-list-empty-"));
  made.push(none);
  // Act
  const items = readVetoList([a, none, b], TODAY);
  // Assert: merged newest first, the empty repo adds nothing
  assert.deepEqual(items.map((i) => [i.repo, i.id]), [
    [b, "corrections/testing/two"],
    [a, "corrections/testing/one"],
  ]);
});

test("vetoCorrection writes vetoed, keeps the other fields, and the note drops off the list", () => {
  const note = correction("noisy", { activated_at: "2026-12-28", sources: ["finding"] }, { count: 4, evidence: ["e1", "e2"] });
  // Arrange: a stamped note with count and evidence a veto must not touch
  const root = repoWith([note]);
  const id = "corrections/testing/noisy";
  assert.equal(readVetoList([root], TODAY).length, 1);

  // Act
  const result = vetoCorrection(root, id, TODAY);

  // Assert: only `vetoed` is added; the note leaves the list and can't be activated again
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
  // Arrange: a real correction and a fact. "corrections/testing/../real" resolves to the real note on disk, so
  // only the id check stops it, and a veto through a path trick must not write
  const root = repoWith([correction("real", { activated_at: "2026-12-28" }), correction("fact", {}, { type: "fact", category: null })]);
  // Act + Assert: every bad id is refused with a veto error
  for (const id of ["corrections/testing/missing", "notes/fact", "../x", "corrections/../../x", "corrections/testing/../real"]) {
    const result = vetoCorrection(root, id, TODAY);
    assert.equal(result.ok, false, id);
    assert.match(result.error ?? "", /veto/i, id);
  }
  assert.equal(read(root, "corrections/testing/real").extra.vetoed, undefined);
});

test("vetoCorrection vetoes a rewritten fact or decision by its id and refuses an unstamped one", () => {
  // Arrange: a rewritten fact, a rewritten decision and a fact the model never touched
  const model = { category: null } as const;
  const root = repoWith([
    correction("f", { rewritten_at: "2026-12-28" }, { ...model, type: "fact" }),
    correction("d", { rewritten_at: "2026-12-28" }, { ...model, type: "decision" }),
    correction("plain", {}, { ...model, type: "fact" }),
  ]);
  // Act + Assert: both rewritten notes are vetoed and leave the list
  assert.deepEqual(vetoCorrection(root, "notes/f", TODAY), { ok: true, error: null });
  assert.deepEqual(vetoCorrection(root, "decisions/d", TODAY), { ok: true, error: null });
  assert.equal(read(root, "notes/f").extra.vetoed, TODAY);
  assert.equal(read(root, "decisions/d").extra.vetoed, TODAY);
  assert.deepEqual(readVetoList([root], TODAY), []);
  // Assert: the unstamped fact is refused and left alone
  assert.equal(vetoCorrection(root, "notes/plain", TODAY).ok, false);
  assert.equal(read(root, "notes/plain").extra.vetoed, undefined);
});
