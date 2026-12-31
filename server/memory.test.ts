import assert from "node:assert/strict";
import { test } from "node:test";
import { citationHash, formatCitation, parseCitation } from "./memory";

test("citations round-trip path:from-to#hash", () => {
  const text = "server/a.ts:10-14#1a2b3c4d";
  const citation = parseCitation(text);
  assert.deepEqual(citation, { path: "server/a.ts", from: 10, to: 14, hash: "1a2b3c4d" });
  assert.equal(formatCitation(citation), text);
});

test("parseCitation rejects a missing hash or a bad range", () => {
  assert.throws(() => parseCitation("server/a.ts:10-14"), /citation/);
  assert.throws(() => parseCitation("server/a.ts:14-10#1a2b3c4d"), /citation/);
  assert.throws(() => parseCitation("server/a.ts:0-3#1a2b3c4d"), /citation/);
});

test("citationHash trims each line and gives 8 hex chars", () => {
  const hash = citationHash(["  const a = 1;", "return a;  "]);
  assert.match(hash, /^[0-9a-f]{8}$/);
  assert.equal(hash, citationHash(["const a = 1;", "return a;"]));
  assert.notEqual(hash, citationHash(["const a = 2;", "return a;"]));
});

import { CORRECTION_CATEGORIES, formatNote, parseNote, type Note } from "./memory";

function note(over: Partial<Note> = {}): Note {
  return {
    slug: "no-provider-branches",
    type: "decision",
    steps: [],
    area: null,
    files: [],
    citations: [],
    verified_at: null,
    last_used: null,
    status: "seeded",
    learned_in: [],
    supports: [],
    supersedes: [],
    superseded_by: [],
    globs: [],
    category: null,
    count: 0,
    evidence: [],
    extra: {},
    body: "",
    ...over,
  };
}

const FACT = `---
type: fact
steps:
  - plan
  - implement
area: server-harness
files:
  - server/harness-layout.ts
citations:
  - server/harness-layout.ts:10-14#1a2b3c4d
verified_at: 2026-10-01
last_used:
status: active
learned_in:
  - S3
supports:
  - decisions/no-provider-branches
supersedes: []
superseded_by: []
approved: yes
reviewers:
  - dm
---

Frontmatter reads flat key: value only.
`;

test("a fact round-trips through parseNote and formatNote", () => {
  const parsed = parseNote(FACT, "flat-frontmatter");
  assert.equal(parsed.slug, "flat-frontmatter");
  assert.equal(parsed.type, "fact");
  assert.deepEqual(parsed.steps, ["plan", "implement"]);
  assert.equal(parsed.area, "server-harness");
  assert.deepEqual(parsed.citations, [{ path: "server/harness-layout.ts", from: 10, to: 14, hash: "1a2b3c4d" }]);
  assert.equal(parsed.last_used, null);
  assert.deepEqual(parsed.supersedes, []);
  assert.deepEqual(parsed.extra, { approved: "yes", reviewers: ["dm"] });
  assert.equal(parsed.body, "\nFrontmatter reads flat key: value only.\n");
  assert.equal(formatNote(parsed), FACT);
});

test("a decision with empty lists and null scalars round-trips from a note", () => {
  const n = note({ body: "\nNo branching on provider.\n", extra: { approved: "" } });
  const text = formatNote(n);
  assert.match(text, /^---\ntype: decision\nsteps: \[\]\narea:\n/);
  assert.deepEqual(parseNote(text, n.slug), n);
});

test("parseNote throws without frontmatter", () => {
  assert.throws(() => parseNote("no frontmatter", "x"), /x/);
});

const AREA = `---
type: area
steps: []
area:
files: []
citations: []
verified_at:
last_used:
status: seeded
learned_in: []
supports: []
supersedes: []
superseded_by: []
globs:
  - server/**
  - shared/*.ts
---

Server-side harness code.
`;

const CORRECTION = `---
type: correction
steps:
  - implement
area: server-harness
files: []
citations: []
verified_at:
last_used: 2026-10-02
status: active
learned_in:
  - S2
supports: []
supersedes: []
superseded_by: []
category: testing
count: 3
evidence:
  - S2
  - corrections/testing/other
---

Write the failing test first.
`;

test("an area keeps its globs and writes no category fields", () => {
  const parsed = parseNote(AREA, "server-harness");
  assert.deepEqual(parsed.globs, ["server/**", "shared/*.ts"]);
  assert.equal(formatNote(parsed), AREA);
  assert.deepEqual(parseNote(formatNote(note({ type: "area", globs: ["a/**"] })), "no-provider-branches").globs, ["a/**"]);
});

test("a correction keeps category, count and evidence", () => {
  const parsed = parseNote(CORRECTION, "missing-red-test");
  assert.equal(parsed.category, "testing");
  assert.equal(parsed.count, 3);
  assert.deepEqual(parsed.evidence, ["S2", "corrections/testing/other"]);
  assert.equal(formatNote(parsed), CORRECTION);
  const n = note({ type: "correction", category: "testing", count: 2, evidence: ["S1"] });
  assert.deepEqual(parseNote(formatNote(n), n.slug), n);
});

test("an unknown status or type throws and names the slug", () => {
  assert.throws(() => parseNote(FACT.replace("status: active", "status: maybe"), "odd-one"), /odd-one.*status/);
  assert.throws(() => parseNote(FACT.replace("type: fact", "type: rumor"), "odd-one"), /odd-one.*type/);
});

test("formatNote never writes a backlinks key", () => {
  for (const type of ["area", "decision", "fact", "correction"] as const) {
    assert.doesNotMatch(formatNote(note({ type, category: "x" })), /backlinks/);
  }
});

test("CORRECTION_CATEGORIES lists the starter categories", () => {
  assert.ok(CORRECTION_CATEGORIES.includes("testing"));
});

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notePath, writeNote } from "./memory";

const tmp = () => mkdtempSync(join(tmpdir(), "memory-"));

test("notePath puts each type in its folder", () => {
  assert.equal(notePath(note({ type: "area", slug: "x" })), "areas/x.md");
  assert.equal(notePath(note({ type: "decision", slug: "x" })), "decisions/x.md");
  assert.equal(notePath(note({ type: "fact", slug: "x" })), "notes/x.md");
  assert.equal(notePath(note({ type: "correction", slug: "x", category: "testing" })), "corrections/testing/x.md");
  assert.throws(() => notePath(note({ type: "correction", slug: "x" })), /category/);
});

test("writeNote creates folders and writes the note", () => {
  const root = tmp();
  const n = note({ type: "correction", slug: "x", category: "testing", status: "active" });
  assert.equal(writeNote(root, n), true);
  const file = join(root, ".harness/memory/corrections/testing/x.md");
  assert.equal(readFileSync(file, "utf8"), formatNote(n));
});

test("writeNote with seededOnly leaves a non-seeded note alone", () => {
  const root = tmp();
  const active = note({ type: "fact", slug: "x", status: "active", body: "\nkept\n" });
  const file = join(root, ".harness/memory/notes/x.md");
  writeNote(root, active);
  const before = readFileSync(file, "utf8");
  assert.equal(writeNote(root, note({ type: "fact", slug: "x", status: "seeded", body: "\nnew\n" }), { seededOnly: true }), false);
  assert.equal(readFileSync(file, "utf8"), before);

  writeNote(root, note({ type: "fact", slug: "x", status: "seeded" }));
  assert.equal(writeNote(root, active, { seededOnly: true }), true);
  assert.equal(readFileSync(file, "utf8"), formatNote(active));
  assert.equal(writeNote(root, note({ type: "fact", slug: "fresh" }), { seededOnly: true }), true);
  assert.ok(existsSync(join(root, ".harness/memory/notes/fresh.md")));
});

import { readMemory } from "./memory";

function seedMemory(root: string): void {
  const base = { status: "active" as const };
  writeNote(root, note({ type: "area", slug: "server-harness", globs: ["server/**"], status: "seeded" }));
  writeNote(root, note({ type: "decision", slug: "no-provider-branches", area: "server-harness", ...base }));
  writeNote(
    root,
    note({
      type: "fact",
      slug: "flat-frontmatter",
      area: "server-harness",
      supports: ["decisions/no-provider-branches"],
      supersedes: ["notes/old-frontmatter"],
      citations: [{ path: "server/harness-layout.ts", from: 1, to: 3, hash: "1a2b3c4d" }],
      ...base,
    }),
  );
  writeNote(root, note({ type: "fact", slug: "old-frontmatter", superseded_by: ["notes/flat-frontmatter"], status: "superseded" }));
  writeNote(root, note({ type: "correction", slug: "missing-red-test", category: "testing", area: "server-harness", count: 3, ...base }));
  writeNote(root, note({ type: "correction", slug: "wide-scope", category: "scope", count: 1, ...base }));
  writeFileSync(join(root, ".harness/memory/SUMMARY.md"), "# Memory\n");
  writeFileSync(join(root, ".harness/memory/notes/broken.md"), "not a note");
}

test("readMemory returns areas, notes, backlinks, summary and bad files", () => {
  const root = tmp();
  seedMemory(root);
  const memory = readMemory(root);
  assert.deepEqual(memory.areas.map((a) => [a.slug, a.globs]), [["server-harness", ["server/**"]]]);
  assert.deepEqual(
    memory.notes.map((n) => n.slug).sort(),
    ["flat-frontmatter", "missing-red-test", "no-provider-branches", "old-frontmatter", "wide-scope"],
  );
  const fact = memory.notes.find((n) => n.slug === "flat-frontmatter");
  assert.equal(fact?.citations[0].path, "server/harness-layout.ts");
  assert.equal(memory.summary, "# Memory\n");
  assert.deepEqual(memory.errors.map((e) => e.path), ["notes/broken.md"]);
  assert.match(memory.errors[0].message, /broken/);

  const sorted = (id: string) => [...(memory.backlinks[id] ?? [])].sort((a, b) => a.from.localeCompare(b.from));
  assert.deepEqual(sorted("areas/server-harness"), [
    { from: "corrections/testing/missing-red-test", rel: "area" },
    { from: "decisions/no-provider-branches", rel: "area" },
    { from: "notes/flat-frontmatter", rel: "area" },
  ]);
  assert.deepEqual(sorted("decisions/no-provider-branches"), [{ from: "notes/flat-frontmatter", rel: "supports" }]);
  assert.deepEqual(sorted("notes/old-frontmatter"), [{ from: "notes/flat-frontmatter", rel: "supersedes" }]);
  assert.deepEqual(sorted("notes/flat-frontmatter"), [{ from: "notes/old-frontmatter", rel: "superseded_by" }]);
});

test("readMemory on a missing folder gives empty memory", () => {
  assert.deepEqual(readMemory(tmp()), { areas: [], notes: [], backlinks: {}, summary: "", errors: [] });
});

import { briefFor, type Memory } from "./memory";

function memoryOf(notes: Note[], areas: Note[] = []): Memory {
  return { areas, notes, backlinks: {}, summary: "", errors: [] };
}

const harnessArea = note({ type: "area", slug: "server-harness", globs: ["server/**", "shared/*.ts"] });
const otherArea = note({ type: "area", slug: "ui", globs: ["ui/**"] });
const inArea = (over: Partial<Note>) => note({ type: "fact", area: "server-harness", status: "active", ...over });

test("briefFor matches areas by glob and orders area, facts, corrections", () => {
  const memory = memoryOf(
    [
      inArea({ slug: "seeded-fact", status: "seeded", body: "\nSeeded fact.\n", files: ["server/a.ts"] }),
      inArea({
        slug: "active-fact",
        body: "\nActive fact.\n",
        citations: [{ path: "server/b.ts", from: 2, to: 4, hash: "1a2b3c4d" }],
      }),
      inArea({ slug: "low", type: "correction", category: "testing", count: 1, body: "\nLow.\n" }),
      inArea({ slug: "high", type: "correction", category: "testing", count: 5, body: "\nHigh.\n" }),
      inArea({ slug: "ui-fact", area: "ui", body: "\nUI fact.\n" }),
    ],
    [harnessArea, otherArea],
  );
  assert.deepEqual(briefFor(memory, { step: "implement", paths: ["server/deep/x.ts"] }), [
    "area server-harness: server/**, shared/*.ts",
    "Active fact. — server/b.ts:2-4",
    "Seeded fact. — server/a.ts",
    "High. (×5)",
    "Low. (×1)",
  ]);
  assert.equal(briefFor(memory, { step: "implement", paths: ["shared/x.ts"] })[0], "area server-harness: server/**, shared/*.ts");
  assert.deepEqual(briefFor(memory, { step: "implement", paths: ["shared/deep/x.ts"] }), []);
});

test("briefFor skips other steps, dead statuses and notes with no area", () => {
  const memory = memoryOf(
    [
      inArea({ slug: "plan-only", steps: ["plan"], body: "\nPlan only.\n" }),
      inArea({ slug: "all-steps", body: "\nAll steps.\n" }),
      inArea({ slug: "u", status: "unverified", body: "\nU.\n" }),
      inArea({ slug: "s", status: "superseded", body: "\nS.\n" }),
      inArea({ slug: "e", status: "expired", body: "\nE.\n" }),
      inArea({ slug: "loose", area: null, body: "\nLoose.\n" }),
    ],
    [harnessArea],
  );
  assert.deepEqual(briefFor(memory, { step: "implement", paths: ["server/a.ts"] }), [
    "area server-harness: server/**, shared/*.ts",
    "All steps.",
  ]);
});

test("briefFor cuts at cap", () => {
  const notes = Array.from({ length: 30 }, (_, i) => inArea({ slug: `f${i}`, body: `\nFact ${i}.\n` }));
  assert.equal(briefFor(memoryOf(notes, [harnessArea]), { step: "plan", paths: ["server/a.ts"] }).length, 15);
  assert.equal(briefFor(memoryOf(notes, [harnessArea]), { step: "plan", paths: ["server/a.ts"] }, 4).length, 4);
});

import { mkdirSync } from "node:fs";

test("readMemory fills a correction's category from its folder", () => {
  const root = tmp();
  const dir = join(root, ".harness/memory/corrections/testing");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "no-cat.md"), formatNote(note({ type: "correction", slug: "no-cat", category: null })));
  const memory = readMemory(root);
  assert.deepEqual(memory.errors, []);
  assert.equal(memory.notes[0].category, "testing");
});

test("readMemory reports a note whose type does not match its folder", () => {
  const root = tmp();
  mkdirSync(join(root, ".harness/memory/decisions"), { recursive: true });
  writeFileSync(join(root, ".harness/memory/decisions/y.md"), formatNote(note({ type: "fact", slug: "y" })));
  const memory = readMemory(root);
  assert.deepEqual(memory.notes, []);
  assert.deepEqual(memory.errors.map((e) => e.path), ["decisions/y.md"]);
});

test("readMemory ignores plain files directly in corrections/", () => {
  const root = tmp();
  mkdirSync(join(root, ".harness/memory/corrections"), { recursive: true });
  writeFileSync(join(root, ".harness/memory/corrections/README.md"), "hello");
  assert.deepEqual(readMemory(root).errors, []);
});

test("notePath and writeNote reject a slug or category that is not one path segment", () => {
  const root = tmp();
  assert.throws(() => writeNote(root, note({ type: "fact", slug: "../../../escaped" })), /slug/);
  assert.throws(() => notePath({ type: "fact", slug: "a/b", category: null }), /slug/);
  assert.throws(() => notePath({ type: "correction", slug: "x", category: ".." }), /category/);
  assert.equal(existsSync(join(root, "escaped.md")), false);
});

test("only the matching type takes globs, category, count and evidence; others keep them in extra", () => {
  const text = "---\ntype: fact\nsteps: []\narea:\nfiles: []\ncitations: []\nverified_at:\nlast_used:\nstatus: seeded\nlearned_in: []\nsupports: []\nsupersedes: []\nsuperseded_by: []\nglobs:\n  - a/**\ncount: 2\n---\nbody\n";
  const n = parseNote(text, "f");
  assert.deepEqual(n.extra, { globs: ["a/**"], count: "2" });
  assert.equal(formatNote(n), text);
});

test("a value ending in --- does not close the frontmatter", () => {
  const text = formatNote(note({ type: "fact", slug: "f", extra: { rule: "see above ---" }, body: "b\n" }));
  const n = parseNote(text, "f");
  assert.deepEqual(n.extra, { rule: "see above ---" });
  assert.equal(n.body, "b\n");
});

import { knownMistakes, liveBrief, STEP_CAPS } from "./memory";

const readAny = () => "";

test("liveBrief keeps eligible facts and decisions and leaves out everything else", () => {
  const memory = memoryOf(
    [
      inArea({ slug: "active", body: "\nActive.\n" }),
      inArea({ slug: "seeded", status: "seeded", body: "\nSeeded.\n", extra: { approved: "no" } }),
      inArea({ slug: "decided", type: "decision", body: "\nDecided.\n" }),
      inArea({ slug: "vetoed", body: "\nVetoed.\n", extra: { vetoed: "wrong" } }),
      inArea({ slug: "fix", type: "correction", category: "testing", count: 3, body: "\nCorrection.\n" }),
      inArea({ slug: "u", status: "unverified", body: "\nU.\n" }),
      inArea({ slug: "s", status: "superseded", body: "\nS.\n" }),
      inArea({ slug: "e", status: "expired", body: "\nE.\n" }),
      inArea({ slug: "plan-only", steps: ["plan"], body: "\nPlan only.\n" }),
      inArea({ slug: "ui-fact", area: "ui", body: "\nUI fact.\n" }),
    ],
    [harnessArea, otherArea],
  );
  const out = liveBrief(memory, { step: "implement", paths: ["server/a.ts"] }, { read: readAny });
  assert.deepEqual(out.lines, ["area server-harness: server/**, shared/*.ts", "Active.", "Decided.", "Seeded."]);
  assert.deepEqual(out.loaded, ["areas/server-harness", "notes/active", "decisions/decided", "notes/seeded"]);
  assert.deepEqual(out.flagged, []);
});

test("liveBrief skips vetoed and dead areas, matches by terms slug, and adds no line for an area without notes", () => {
  const vetoedArea = note({ type: "area", slug: "ui", globs: ["ui/**"], extra: { vetoed: "no" } });
  const deadArea = note({ type: "area", slug: "old", globs: ["server/**"], status: "expired" });
  const memory = memoryOf(
    [
      inArea({ slug: "a", area: "ui", body: "\nIn vetoed area.\n" }),
      inArea({ slug: "b", area: "old", body: "\nIn dead area.\n" }),
      inArea({ slug: "c", area: "server-harness", body: "\nOnly hit by terms.\n" }),
    ],
    [vetoedArea, deadArea, harnessArea, note({ type: "area", slug: "empty", globs: ["server/**"] })],
  );
  assert.deepEqual(liveBrief(memory, { step: "plan", paths: ["ui/x.ts", "server/y.ts"] }, { read: readAny }).lines, [
    "area server-harness: server/**, shared/*.ts",
    "Only hit by terms.",
  ]);
  const byTerms = liveBrief(memory, { step: "plan", paths: [], terms: ["server-harness"] }, { read: readAny });
  assert.deepEqual(byTerms.lines, ["area server-harness: server/**, shared/*.ts", "Only hit by terms."]);
  assert.deepEqual(liveBrief(memory, { step: "plan", paths: [] }, { read: readAny }).lines, []);
});

test("liveBrief ranks active before seeded, step-named before step-agnostic, newer verified_at first, null last", () => {
  const memory = memoryOf(
    [
      inArea({ slug: "a-seeded", status: "seeded", body: "\nSeeded.\n" }),
      inArea({ slug: "b-null", body: "\nNull date.\n" }),
      inArea({ slug: "c-agnostic-new", verified_at: "2026-03-01", body: "\nAgnostic new.\n" }),
      inArea({ slug: "d-old", steps: ["plan"], verified_at: "2026-01-01", body: "\nNamed old.\n" }),
      inArea({ slug: "e-new", steps: ["plan"], verified_at: "2026-02-01", body: "\nNamed new.\n" }),
      inArea({ slug: "f-named-null", steps: ["plan"], body: "\nNamed null.\n" }),
    ],
    [harnessArea],
  );
  assert.deepEqual(liveBrief(memory, { step: "plan", paths: ["server/a.ts"] }, { read: readAny }).lines.slice(1), [
    "Named new.",
    "Named old.",
    "Named null.",
    "Agnostic new.",
    "Null date.",
    "Seeded.",
  ]);
});

test("liveBrief drops and flags notes whose citations or files no longer hold", () => {
  const src = ["l1", "l2", "l3", "l4"];
  const reads: string[] = [];
  const read = (path: string) => {
    reads.push(path);
    return path === "src/x.ts" ? src.join("\n") : null;
  };
  const good = { path: "src/x.ts", from: 2, to: 3, hash: citationHash(["l2", "l3"]) };
  const stale = { ...good, hash: "00000000" };
  const outOfRange = { path: "src/x.ts", from: 3, to: 9, hash: citationHash(["l3", "l4"]) };
  const gone = { path: "src/gone.ts", from: 1, to: 2, hash: good.hash };
  const memory = memoryOf(
    [
      inArea({ slug: "ok", body: "\nOk.\n", citations: [good, { ...good }] }),
      inArea({ slug: "moved", body: "\nMoved.\n", citations: [stale] }),
      inArea({ slug: "range", body: "\nRange.\n", citations: [outOfRange] }),
      inArea({ slug: "missing", body: "\nMissing.\n", citations: [gone] }),
      inArea({ slug: "one-bad", body: "\nOne bad.\n", citations: [good, stale] }),
      inArea({ slug: "files-ok", body: "\nFiles ok.\n", files: ["src/x.ts"] }),
      inArea({ slug: "files-gone", body: "\nFiles gone.\n", files: ["src/x.ts", "src/nope.ts"] }),
      inArea({ slug: "bare", body: "\nBare.\n" }),
    ],
    [harnessArea],
  );
  const out = liveBrief(memory, { step: "plan", paths: ["server/a.ts"] }, { read });
  assert.deepEqual(out.lines, [
    "area server-harness: server/**, shared/*.ts",
    "Bare.",
    "Files ok. — src/x.ts",
    "Ok. — src/x.ts:2-3, src/x.ts:2-3",
  ]);
  assert.deepEqual(out.flagged, [
    { note: "notes/files-gone", citation: "src/nope.ts", reason: "missing" },
    { note: "notes/missing", citation: formatCitation(gone), reason: "missing" },
    { note: "notes/moved", citation: formatCitation(stale), reason: "moved" },
    { note: "notes/one-bad", citation: formatCitation(stale), reason: "moved" },
    { note: "notes/range", citation: formatCitation(outOfRange), reason: "moved" },
  ]);
  assert.deepEqual([...reads].sort(), [...new Set(reads)].sort());
});

import { brokenCitations } from "./memory";

test("brokenCitations flags nothing for holding citations, missing or moved otherwise, and a gone file of a files-only note", () => {
  const read = (path: string) => (path === "src/x.ts" ? "l1\nl2\nl3\nl4" : null);
  const good = { path: "src/x.ts", from: 2, to: 3, hash: citationHash(["l2", "l3"]) };
  const stale = { ...good, hash: "00000000" };
  const gone = { path: "src/gone.ts", from: 1, to: 2, hash: good.hash };
  // A note whose citations all hold is clean.
  assert.deepEqual(brokenCitations(inArea({ slug: "ok", citations: [good] }), read), []);
  // A hash mismatch is moved, an unreadable file is missing, and both are reported.
  assert.deepEqual(brokenCitations(inArea({ slug: "bad", citations: [stale, gone] }), read), [
    { note: "notes/bad", citation: formatCitation(stale), reason: "moved" },
    { note: "notes/bad", citation: formatCitation(gone), reason: "missing" },
  ]);
  // Without citations, a listed file that is gone is flagged.
  assert.deepEqual(brokenCitations(inArea({ slug: "f", files: ["src/x.ts", "src/nope.ts"] }), read), [
    { note: "notes/f", citation: "src/nope.ts", reason: "missing" },
  ]);
});

test("liveBrief flags every failing citation of a note, not just the first", () => {
  const stale = { path: "src/x.ts", from: 1, to: 1, hash: "00000000" };
  const gone = { path: "src/gone.ts", from: 1, to: 1, hash: "00000000" };
  const memory = memoryOf([inArea({ slug: "two-bad", citations: [stale, gone] })], [harnessArea]);
  const out = liveBrief(memory, { step: "plan", paths: ["server/a.ts"] }, { read: (p) => (p === "src/x.ts" ? "l1" : null) });
  assert.deepEqual(out.lines, []);
  assert.deepEqual(out.flagged, [
    { note: "notes/two-bad", citation: formatCitation(stale), reason: "moved" },
    { note: "notes/two-bad", citation: formatCitation(gone), reason: "missing" },
  ]);
});

test("STEP_CAPS holds the per-step line caps", () => {
  assert.deepEqual(STEP_CAPS, { plan: 8, implement: 12, review: 12, fix: 8 });
});

test("liveBrief emits no area line when its only note fails its citation", () => {
  const stale = { path: "src/x.ts", from: 1, to: 1, hash: "00000000" };
  const memory = memoryOf([inArea({ slug: "only", citations: [stale] })], [harnessArea]);
  const out = liveBrief(memory, { step: "plan", paths: ["server/a.ts"] }, { read: () => "l1" });
  assert.deepEqual(out.lines, []);
  assert.deepEqual(out.loaded, []);
  assert.equal(out.flagged.length, 1);
});

test("liveBrief caps lines by step with area lines counted, and cap overrides", () => {
  const notes = Array.from({ length: 20 }, (_, i) => inArea({ slug: `f${String(i).padStart(2, "0")}`, body: `\nFact ${i}.\n` }));
  const memory = memoryOf(notes, [harnessArea]);
  const count = (step: string, opts?: { cap?: number }) =>
    liveBrief(memory, { step, paths: ["server/a.ts"] }, { read: readAny, ...opts }).lines.length;
  assert.deepEqual(["plan", "implement", "review", "fix", "other"].map((s) => count(s)), [8, 12, 12, 8, 8]);
  assert.equal(count("plan", { cap: 4 }), 4);
  assert.equal(count("plan", { cap: 20 }), 20);
});

test("liveBrief skips a note whose new area line does not fit and tries the next", () => {
  const memory = memoryOf(
    [
      inArea({ slug: "a1", body: "\nA one.\n" }),
      inArea({ slug: "b1", area: "ui", body: "\nB one.\n" }),
      inArea({ slug: "c-a2", body: "\nA two.\n" }),
    ],
    [harnessArea, otherArea],
  );
  const out = liveBrief(memory, { step: "plan", paths: ["server/a.ts", "ui/x.ts"] }, { read: readAny, cap: 3 });
  assert.deepEqual(out.lines, ["area server-harness: server/**, shared/*.ts", "A one.", "A two."]);
  assert.deepEqual(out.loaded, ["areas/server-harness", "notes/a1", "notes/c-a2"]);
});

test("liveBrief cuts each line to 199 characters plus an ellipsis", () => {
  const longArea = { ...harnessArea, globs: Array.from({ length: 40 }, (_, i) => `server/dir${i}/**`) };
  const memory = memoryOf([inArea({ slug: "long", body: `\n${"x".repeat(300)}\n` })], [longArea]);
  const out = liveBrief(memory, { step: "plan", paths: ["server/dir1/a.ts"] }, { read: readAny });
  assert.equal(out.lines.length, 2);
  for (const line of out.lines) {
    assert.equal(line.length, 200);
    assert.equal(line.endsWith("…"), true);
  }
});

test("a candidate correction parses and round-trips, but reaches neither briefFor nor liveBrief", () => {
  // A candidate is a captured mistake not yet trusted: it must be readable and writable.
  const candidate = note({
    type: "correction",
    slug: "add-a-failing-test-first",
    category: "testing",
    area: "server-harness",
    status: "candidate",
    count: 1,
    evidence: ["https://example.test/pr/1"],
  });
  const parsed = parseNote(formatNote(candidate), candidate.slug);
  assert.equal(parsed.status, "candidate");
  assert.deepEqual(parsed, candidate);

  // Beside a live fact, so the brief is non-empty and the candidate's absence means something.
  const memory = memoryOf(
    [inArea({ slug: "live", body: "\nLive fact.\n" }), { ...candidate, body: "\nCandidate rule.\n" }],
    [harnessArea],
  );
  const query = { step: "implement", paths: ["server/a.ts"] };
  assert.deepEqual(briefFor(memory, query), ["area server-harness: server/**, shared/*.ts", "Live fact."]);
  assert.deepEqual(liveBrief(memory, query, { read: readAny }).lines, ["area server-harness: server/**, shared/*.ts", "Live fact."]);
});

test("Known mistakes picks at most 5 active, not-vetoed corrections for a matching area or named file, by count then id", () => {
  const fix = (over: Partial<Note>) => note({ type: "correction", category: "testing", status: "active", area: "server-harness", count: 1, ...over });
  const memory = memoryOf(
    [
      fix({ slug: "b-two", count: 2, body: "\nSecond.\n" }),
      fix({ slug: "a-two", count: 2, body: "\nFirst of the twos.\n" }),
      fix({ slug: "top", count: 9, body: `\n${"x".repeat(250)}\n` }),
      fix({ slug: "by-file", area: "ui", count: 3, files: ["lib/x.ts"], body: "\nNamed by file.\n" }),
      fix({ slug: "candidate", status: "candidate", count: 99, body: "\nCandidate.\n" }),
      fix({ slug: "vetoed", count: 99, extra: { vetoed: "wrong" }, body: "\nVetoed.\n" }),
      fix({ slug: "other-area", area: "ui", count: 99, body: "\nOther area.\n" }),
      fix({ slug: "one-1", count: 1, body: "\nOne.\n" }),
      fix({ slug: "one-2", count: 1, body: "\nCut by the cap.\n" }),
      inArea({ slug: "a-fact", body: "\nNot a correction.\n" }),
    ],
    [harnessArea, otherArea],
  );
  const picked = knownMistakes(memory, "Change server-harness and edit lib/x.ts");
  assert.deepEqual(
    picked.map((m) => m.noteId),
    ["corrections/testing/top", "corrections/testing/by-file", "corrections/testing/a-two", "corrections/testing/b-two", "corrections/testing/one-1"],
  );
  assert.equal(picked[0].line, `${"x".repeat(199)}…`);
  assert.equal(picked[2].line, "First of the twos. (×2)");
  assert.deepEqual(knownMistakes(memory, "nothing relevant here"), []);
});

test("Known mistakes names a file only on a path boundary, not as the tail of a longer path", () => {
  // Arrange: a note on x.ts; a story naming lib/x.ts must not match it, one naming x.ts must.
  const memory = memoryOf(
    [note({ type: "correction", category: "testing", status: "active", area: "ui", slug: "on-x", count: 1, files: ["x.ts"], body: "\nOn x.\n" })],
    [harnessArea],
  );

  // Act / Assert
  assert.deepEqual(knownMistakes(memory, "Edit lib/x.ts and lib/index.ts"), []);
  assert.deepEqual(knownMistakes(memory, "Edit x.tsx only"), []);
  assert.deepEqual(
    knownMistakes(memory, "Edit `x.ts`, then run").map((m) => m.noteId),
    ["corrections/testing/on-x"],
  );
});
