import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { activityFile } from "./activity-log";
import { decisionsTsv, recordDecision, recordDecisionIn, storyDecisions } from "./decision-log";
import { readStoryFiles } from "./harness-layout";
import { block } from "./initiative-loop/common";

let root: string;
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), "decision-log-"))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

const lines = (dir: string) =>
  readFileSync(activityFile(dir), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

test("a decision line carries kind, by and why, and who is you only when you decided", () => {
  // Arrange: a story path four levels under the initiative dir (initiative/phases/p/stories/S1.md).
  const dir = join(root, "my-init");
  const story = { path: join(dir, "phases", "p1", "stories", "S1.md"), id: "S1" };

  // Act
  recordDecision(story, { kind: "plan", text: "You approved the plan", by: "you", why: "looks right" });
  recordDecision(story, { kind: "review", text: "Review passed S1", by: "reviewer", why: "no findings" });

  // Assert
  const [a, b] = lines(dir);
  assert.deepEqual({ ...a, at: typeof a.at }, { at: "string", who: "you", text: "You approved the plan", story: "S1", initiative: "my-init", kind: "plan", by: "you", why: "looks right" });
  assert.equal(b.who, "loop");
  assert.equal(b.by, "reviewer");
});

test("why is cut to one line of at most 200 characters", () => {
  const dir = join(root, "init");

  recordDecisionIn(dir, "S1", { kind: "verify", text: "Verify failed", by: "plugin", why: `first line\nsecond line ${"x".repeat(300)}` });
  recordDecisionIn(dir, "S1", { kind: "verify", text: "Verify failed", by: "plugin", why: "y".repeat(300) });

  const [a, b] = lines(dir);
  assert.equal(a.why, "first line");
  assert.equal((b.why as string).length, 200);
});

test("an unwritable initiative dir does not throw", () => {
  // Arrange: the initiative dir is a file, so the log cannot be created under it.
  const blocked = join(root, "blocked");
  writeFileSync(blocked, "not a directory");

  // Act + Assert: recording is a record, never a gate.
  assert.doesNotThrow(() => recordDecisionIn(blocked, "S1", { kind: "note", text: "x", by: "plugin", why: "y" }));
});

test("storyDecisions returns one story's lines oldest first, and a line without kind reads as note", () => {
  const dir = join(root, "init");
  mkdirSync(dir, { recursive: true });
  const old = { at: "2026-01-01T10:00:00.000Z", who: "loop", text: "Loop started S1", story: "S1" };
  const other = { at: "2026-01-01T11:00:00.000Z", who: "loop", text: "Loop started S2", story: "S2" };
  writeFileSync(activityFile(dir), `${JSON.stringify(old)}\n${JSON.stringify(other)}\n`);
  recordDecisionIn(dir, "S1", { kind: "review", text: "Review passed S1", by: "reviewer", why: "clean" });

  const found = storyDecisions(dir, "S1");

  assert.deepEqual(found.map((d) => [d.text, d.kind]), [["Loop started S1", "note"], ["Review passed S1", "review"]]);
});

// A story file under initiative/phases/p1/stories, read back the way the loop reads it.
const readStory = (dir: string) => readStoryFiles(join(dir, "phases", "p1")).find((s) => s.id === "S1")!;
function blockedFixture() {
  const dir = join(root, "my-init");
  const stories = join(dir, "phases", "p1", "stories");
  mkdirSync(stories, { recursive: true });
  writeFileSync(join(stories, "S1.md"), "---\nid: S1\ntitle: Demo\nstatus: implementing\n---\n\n## Goal\n\nShip it.\n");
  return { dir, story: readStory(dir) };
}

test("block writes one block line with the cause and reason as why, even when it sets an alert", () => {
  // Arrange
  const { dir, story } = blockedFixture();

  // Act
  block(story, "Tests keep failing", "same-test-failing", "step", true, undefined, "same-test-failing");

  // Assert: the alert line is written when the alert is sent, not here.
  const written = storyDecisions(dir, "S1");
  assert.deepEqual(written.map((l) => [l.kind, l.text, l.why]), [["block", "Loop blocked S1 (step)", "same-test-failing: Tests keep failing"]]);
});

test("block without an alert writes only the block line", () => {
  const { dir, story } = blockedFixture();

  block(story, "Session died", "session-died", "step");

  assert.deepEqual(storyDecisions(dir, "S1").map((d) => d.kind), ["block"]);
});

test("decisionsTsv gives a header and one row per decision, with tab, newline, CR and backslash escaped", () => {
  // Arrange: a decision whose text and why hold every character that would break a TSV row.
  const rows = [
    { at: "2026-01-01T00:00:00Z", kind: "plan", by: "you", text: "a\tb", why: "line1\nline2\r\\end" },
    { at: "2026-01-02T00:00:00Z", kind: "merge", by: "policy", text: "merged", why: "" },
  ];

  // Act
  const tsv = decisionsTsv(rows);

  // Assert: the header, then each decision on exactly one line, escapes spelled out.
  assert.equal(
    tsv,
    ["at\tkind\tby\ttext\twhy", "2026-01-01T00:00:00Z\tplan\tyou\ta\\tb\tline1\\nline2\\r\\\\end", "2026-01-02T00:00:00Z\tmerge\tpolicy\tmerged\t", ""].join("\n"),
  );
  assert.equal(tsv.split("\n").length, 4);
});
