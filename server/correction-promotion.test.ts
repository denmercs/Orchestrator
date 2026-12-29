import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { checkForm, promotable, promoteCorrections, promotionStory, retirePromotion } from "./correction-promotion";
import { readStoryFiles } from "./harness-layout";
import { parseNote, readMemory, writeNote, type Note } from "./memory";
import { emptyNote } from "./repo-facts";

// A correction note that qualifies for promotion unless a field is overridden.
function correction(over: Partial<Note> = {}, extra: Note["extra"] = {}): Note {
  return {
    ...emptyNote("add-a-regression-test", "correction", "2026-12-01"),
    category: "testing",
    status: "active",
    count: 5,
    evidence: ["https://example.test/pull/1", "https://example.test/pull/2"],
    body: "Add a regression test for every fixed bug\n",
    extra,
    ...over,
  };
}

test("promotable picks only active corrections at 5 mentions with no failures, veto or earlier promotion", () => {
  // Arrange and assert: the qualifying note, then one note per reason it must not qualify
  assert.equal(promotable(correction()), true);
  assert.equal(promotable(correction({ count: 8 }, { failures: "0" })), true);
  assert.equal(promotable(correction({ count: 4 })), false);
  assert.equal(promotable(correction({ status: "candidate" })), false);
  assert.equal(promotable(correction({ status: "superseded" })), false);
  assert.equal(promotable(correction({}, { failures: "1" })), false);
  assert.equal(promotable(correction({}, { vetoed: "2026-12-20" })), false);
  assert.equal(promotable(correction({}, { promotion_story: "S9" })), false);
  assert.equal(promotable({ ...correction(), type: "fact" }), false);
});

test("checkForm picks one check per category, and lint only when the repo has a lint command", () => {
  assert.equal(checkForm("types", null), "type");
  assert.equal(checkForm("testing", null), "test");
  assert.equal(checkForm("error-handling", null), "test");
  assert.equal(checkForm("ci-env", null), "test");
  assert.equal(checkForm("security", null), "test");
  assert.equal(checkForm("conventions", "npx biome check"), "lint");
  assert.equal(checkForm("boundaries", "npx biome check"), "lint");
  assert.equal(checkForm("conventions", null), "test");
  assert.equal(checkForm("boundaries", null), "test");
  assert.equal(checkForm("scope", "npx biome check"), "review");
  assert.equal(checkForm("performance", null), "review");
  assert.equal(checkForm("my-own-category", "npx biome check"), "review");
});

test("promotionStory names the check form, the correction and its evidence, and points back at the note", () => {
  // Act
  const story = promotionStory(correction(), "test", null);
  const text = story.text("S7");
  // Assert: frontmatter
  assert.match(story.title, /Add a regression test for every fixed bug/);
  assert.match(text, /^---\nid: S7\n/);
  assert.match(text, /\nstatus: todo\n/);
  assert.match(text, /\ndiscovered_from: corrections\/testing\/add-a-regression-test\n/);
  // Assert: the goal says which form to build, the phrase and the evidence
  assert.match(text, /test that fails/i);
  assert.match(text, /Add a regression test for every fixed bug/);
  assert.match(text, /https:\/\/example\.test\/pull\/2/);
  assert.match(text, /5 times/);
  assert.doesNotMatch(text, /biome/);
});

test("promotionStory for the lint form names the repo's lint command", () => {
  const text = promotionStory(correction({ category: "conventions" }), "lint", "npx biome check").text("S7");
  assert.match(text, /lint rule/i);
  assert.match(text, /npx biome check/);
  // Assert: the type and review forms each carry their own wording
  assert.match(promotionStory(correction({ category: "types" }), "type", null).text("S7"), /npm run typecheck/);
  assert.match(promotionStory(correction({ category: "scope" }), "review", null).text("S7"), /Review checklist/);
});

const roots: string[] = [];
after(() => roots.forEach((root) => { rmSync(root, { recursive: true, force: true }); }));

// A repo with one initiative and one phase holding a merged story S1; `notes` are written to its memory.
function repo(notes: Note[], pipeline?: object) {
  const root = mkdtempSync(join(tmpdir(), "promotion-"));
  roots.push(root);
  const dir = join(root, ".harness", "initiatives", "t");
  const phaseDir = join(dir, "phases", "1-p");
  mkdirSync(join(phaseDir, "stories"), { recursive: true });
  writeFileSync(join(phaseDir, "stories", "01-first.md"), "---\nid: S1\nstatus: merged\n---\n");
  if (pipeline) {
    mkdirSync(join(root, ".orchestrator"));
    writeFileSync(join(root, ".orchestrator", "pipeline.json"), JSON.stringify(pipeline));
  }
  for (const note of notes) writeNote(root, note);
  return { root, phaseDir, init: { root, slug: "t", dir } };
}
const noteNamed = (root: string, slug: string) => readMemory(root).notes.find((n) => n.slug === slug) as Note;
const promoted = (phaseDir: string) => readStoryFiles(phaseDir).filter((s) => s.meta.discovered_from?.startsWith("corrections/"));

test("promoteCorrections files one todo story for a qualifying note, stamps the note, and a second run files nothing", () => {
  // Arrange: one note that qualifies, and one each that must not (count 4, a failure, vetoed, still a candidate)
  const { root, phaseDir, init } = repo([
    correction(),
    correction({ slug: "too-few", count: 4 }),
    correction({ slug: "failed" }, { failures: "2" }),
    correction({ slug: "vetoed" }, { vetoed: "2026-12-20" }),
    correction({ slug: "candidate", status: "candidate" }),
  ]);

  // Act
  const first = promoteCorrections({ init, phaseDir, today: "2026-12-29" });
  const second = promoteCorrections({ init, phaseDir, today: "2026-12-30" });

  // Assert: exactly one story, todo, pointing back at the note, with the goal naming the form
  assert.deepEqual(first, ["S2"]);
  assert.deepEqual(second, []);
  const stories = promoted(phaseDir);
  assert.equal(stories.length, 1);
  assert.equal(stories[0].id, "S2");
  assert.equal(stories[0].meta.status, "todo");
  assert.equal(stories[0].meta.discovered_from, "corrections/testing/add-a-regression-test");
  assert.match(readFileSync(stories[0].path, "utf8"), /test that fails/i);
  // The note carries the story id and the day it was filed; the others are untouched
  const note = noteNamed(root, "add-a-regression-test");
  assert.equal(note.extra.promotion_story, "S2");
  assert.equal(note.extra.promoted_at, "2026-12-29");
  assert.equal(noteNamed(root, "too-few").extra.promotion_story, undefined);
});

test("promoteCorrections names the lint command only when the repo's pipeline sets one", () => {
  const conv = () => correction({ slug: "name-it-well", category: "conventions", body: "Name files after what they export\n" });
  const withLint = repo([conv()], { lint: "npx biome check" });
  promoteCorrections({ init: withLint.init, phaseDir: withLint.phaseDir });
  assert.match(readFileSync(promoted(withLint.phaseDir)[0].path, "utf8"), /npx biome check/);

  const without = repo([conv()]);
  promoteCorrections({ init: without.init, phaseDir: without.phaseDir });
  const text = readFileSync(promoted(without.phaseDir)[0].path, "utf8");
  assert.match(text, /test that fails/i);
  assert.doesNotMatch(text, /lint rule/i);
});

test("promoteCorrections does not refile when a story already carries the note's id, and stamps the note with it", () => {
  // Arrange: a crash after the story was written and before the note was stamped
  const { root, phaseDir, init } = repo([correction()]);
  writeFileSync(join(phaseDir, "stories", "02-earlier.md"), "---\nid: S5\nstatus: todo\ndiscovered_from: corrections/testing/add-a-regression-test\n---\n");

  // Act
  const filed = promoteCorrections({ init, phaseDir });

  // Assert
  assert.deepEqual(filed, []);
  assert.equal(promoted(phaseDir).length, 1);
  assert.equal(noteNamed(root, "add-a-regression-test").extra.promotion_story, "S5");
});

test("promoteCorrections files at most 5 stories per call, most-repeated first, and the rest wait", () => {
  const notes = [1, 2, 3, 4, 5, 6, 7].map((n) => correction({ slug: `rule-${n}`, count: 5 + n, body: `Rule ${n}\n` }));
  const { phaseDir, init } = repo(notes);
  assert.equal(promoteCorrections({ init, phaseDir }).length, 5);
  assert.match(readFileSync(promoted(phaseDir)[0].path, "utf8"), /Rule 7/);
  assert.equal(promoteCorrections({ init, phaseDir }).length, 2);
});

test("promoteCorrections still files the other notes after one that can't be stamped", () => {
  // Arrange: the first note (highest count) has a read-only file, so stamping it throws
  const { root, phaseDir, init } = repo([correction({ slug: "locked", count: 9 }), correction()]);
  chmodSync(join(root, ".harness/memory/corrections/testing/locked.md"), 0o444);
  const warn = mock.method(console, "warn", () => {});

  // Act
  const filed = promoteCorrections({ init, phaseDir });
  warn.mock.restore();

  // Assert: the failure is a warning and the next note is filed and stamped
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(filed.includes("S3"));
  assert.ok(noteNamed(root, "add-a-regression-test").extra.promotion_story);
});

test("retirePromotion supersedes the note and points it at the PR; other ids and missing notes are ignored", () => {
  // Arrange
  const { root } = repo([correction()]);
  const id = "corrections/testing/add-a-regression-test";

  // Act and assert: a non-correction id or an unknown note changes nothing
  assert.equal(retirePromotion(root, "acceptance", "https://example.test/pull/9"), false);
  assert.equal(retirePromotion(root, "corrections/testing/missing", "https://example.test/pull/9"), false);
  assert.equal(retirePromotion(root, "corrections/../../x", "https://example.test/pull/9"), false);
  assert.equal(noteNamed(root, "add-a-regression-test").status, "active");
  assert.equal(retirePromotion(root, id, "https://example.test/pull/9"), true);
  const note = parseNote(readFileSync(join(root, ".harness/memory", `${id}.md`), "utf8"), "add-a-regression-test");
  assert.equal(note.status, "superseded");
  assert.equal(note.extra.promoted_to, "https://example.test/pull/9");
  assert.equal(note.count, 5);
});
