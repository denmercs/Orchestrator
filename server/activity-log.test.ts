import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { activityFile, appendActivity, readActivity } from "./activity-log";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "activity-log-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Arrange: one initiative file with three entries (written out of order) and a global file
// holding an H1-era line (no text) plus a corrupt line.
function fixture() {
  const initiative = join(dir, "init");
  appendActivity(initiative, { at: "2026-01-02T10:00:00.000Z", who: "loop", text: "Loop started V1", story: "V1" });
  appendActivity(initiative, { at: "2026-01-04T10:00:00.000Z", who: "you", text: "You retried V1", story: "V1" });
  appendActivity(initiative, { at: "2026-01-03T10:00:00.000Z", who: "loop", text: "Loop opened PR #7 for V1", story: "V1" });
  const global = join(dir, "global.jsonl");
  const old = { at: "2026-01-01T10:00:00.000Z", who: "you", action: "retry", story: "V0", ok: true, error: null };
  writeFileSync(global, `${JSON.stringify(old)}\nnot json at all\n`);
  return { initiative, global };
}

test("entries from the initiative file and the global file come back newest first with the corrupt line skipped", () => {
  const { initiative, global } = fixture();

  const entries = readActivity([activityFile(initiative), global]);

  assert.deepEqual(entries.map((e) => e.text), [
    "You retried V1",
    "Loop opened PR #7 for V1",
    "Loop started V1",
    "You retried V0", // old H1 line: text built from its action and story
  ]);
  assert.equal(readFileSync(activityFile(initiative), "utf8").trim().split("\n").length, 3);
});

test("who filters to one side and limit keeps only the newest entries", () => {
  const { initiative, global } = fixture();
  const files = [activityFile(initiative), global];

  assert.deepEqual(readActivity(files, { who: "loop" }).map((e) => e.text), ["Loop opened PR #7 for V1", "Loop started V1"]);
  assert.deepEqual(readActivity(files, { who: "you" }).map((e) => e.text), ["You retried V1", "You retried V0"]);
  assert.deepEqual(readActivity(files, { limit: 2 }).map((e) => e.text), ["You retried V1", "Loop opened PR #7 for V1"]);
});

test("entries stamped the same millisecond come back last-written first", () => {
  const initiative = join(dir, "init");
  const at = "2026-01-05T10:00:00.000Z";
  appendActivity(initiative, { at, who: "loop", text: "Loop paused V1 (usage limit)", story: "V1" });
  appendActivity(initiative, { at, who: "loop", text: "Loop resumed V1", story: "V1" });

  const entries = readActivity([activityFile(initiative)]);

  assert.deepEqual(entries.map((e) => e.text), ["Loop resumed V1", "Loop paused V1 (usage limit)"]);
});

test("a missing file reads as no entries", () => {
  assert.deepEqual(readActivity([join(dir, "nope.jsonl")]), []);
});

test("readActivity keeps kind, by and why on a decision line", () => {
  // Arrange: one decision line as the decision log writes it.
  const initiative = join(dir, "init");
  appendActivity(initiative, { at: "2026-01-02T10:00:00.000Z", who: "loop", text: "Loop passed Review", story: "V1", kind: "review", by: "reviewer", why: "no findings" });

  const [entry] = readActivity([activityFile(initiative)]);

  assert.equal(entry.kind, "review");
  assert.equal(entry.by, "reviewer");
  assert.equal(entry.why, "no findings");
});

test("readActivity drops a kind it does not know, so the line reads as a note", () => {
  // Arrange: a hand-edited line with a kind no reader handles.
  const initiative = join(dir, "init");
  mkdirSync(initiative, { recursive: true });
  writeFileSync(activityFile(initiative), `${JSON.stringify({ at: "2026-01-02T10:00:00.000Z", who: "loop", text: "Odd", story: "V1", kind: "bogus", by: "x", why: "y" })}\n`);

  // Act
  const [entry] = readActivity([activityFile(initiative)]);

  // Assert: the line is still read, but its kind is unset.
  assert.equal(entry.text, "Odd");
  assert.equal(entry.kind, undefined);
  assert.equal(entry.why, "y");
});
