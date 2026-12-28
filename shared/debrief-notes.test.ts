import assert from "node:assert/strict";
import { test } from "node:test";
import { checkDebriefNotes, checkScenarios, DEBRIEF_NOTES_FORMAT, debriefNotes, type DebriefNotes } from "./debrief-notes";

const valid = {
  version: 1,
  summary: "Adds the renderer.",
  stops: [{ file: "server/a.ts", line: 3, why: "Entry point." }],
  notes: [
    { kind: "decision", file: "server/a.ts", line: 5, text: "Chose X.", rejected: "Y, because Z." },
    { kind: "watch", file: "server/a.ts", line: 9, text: "Check this." },
  ],
  boxes: [{ id: "server/a.ts#run", label: "Run", scenario: "run > works" }],
  built: [{ text: "Page renderer.", file: "server/a.ts", match: "match" }],
};

test("debriefNotes accepts a valid version 1 file", () => {
  assert.equal(debriefNotes.safeParse(valid).success, true);
});

test("debriefNotes rejects a decision with no rejected, a bad kind and version 2", () => {
  const decision = { kind: "decision", file: "a.ts", line: 1, text: "Chose X." };
  assert.equal(debriefNotes.safeParse({ ...valid, notes: [decision] }).success, false);
  assert.equal(debriefNotes.safeParse({ ...valid, notes: [{ ...decision, kind: "idea" }] }).success, false);
  assert.equal(debriefNotes.safeParse({ ...valid, version: 2 }).success, false);
});

test("DEBRIEF_NOTES_FORMAT tells the Debrief agent the rules", () => {
  for (const phrase of ["rejected", "#", "describe > test", "at most 5", "match"]) {
    assert.ok(DEBRIEF_NOTES_FORMAT.includes(phrase), phrase);
  }
});

const lines = (file: string) => ({ "server/a.ts": 20, "server/b.ts": 5 })[file];
const stop = (n: number) => ({ file: "server/a.ts", line: n, why: `Stop ${n}.` });

test("checkDebriefNotes turns a non-object or wrong version into one problem and no notes", () => {
  for (const raw of ["nope", null, { ...valid, version: 2 }]) {
    const { notes, problems } = checkDebriefNotes(raw, lines);
    assert.equal(notes, null);
    assert.equal(problems.length, 1);
  }
});

test("checkDebriefNotes drops one bad note and keeps the rest", () => {
  const bad = { kind: "decision", file: "server/a.ts", line: 2, text: "No rejected." };
  const { notes, problems } = checkDebriefNotes({ ...valid, notes: [valid.notes[1], bad, valid.notes[0]] }, lines);
  assert.deepEqual(notes?.notes, [valid.notes[1], valid.notes[0]]);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /^notes\[1\]: /);
});

test("checkDebriefNotes keeps the first 5 stops with one line", () => {
  const { notes, problems } = checkDebriefNotes({ ...valid, stops: [1, 2, 3, 4, 5, 6, 7].map(stop) }, lines);
  assert.deepEqual(notes?.stops.map((s) => s.line), [1, 2, 3, 4, 5]);
  assert.deepEqual(problems, ["stops: 7 given, kept the first 5"]);
});

test("checkDebriefNotes drops a stop past the end of its file or on a file it doesn't know", () => {
  const stops = [stop(20), stop(21), { file: "server/gone.ts", line: 1, why: "Deleted." }];
  const { notes, problems } = checkDebriefNotes({ ...valid, stops }, lines);
  assert.deepEqual(notes?.stops, [stop(20)]);
  assert.equal(problems.length, 2);
  assert.match(problems[0]!, /^stops\[1\]: /);
  assert.match(problems[1]!, /^stops\[2\]: /);
});

test("checkDebriefNotes drops a note on a missing line and passes boxes and scenarios through", () => {
  const far = { kind: "note", file: "server/b.ts", line: 6, text: "Too far." };
  const { notes, problems } = checkDebriefNotes({ ...valid, notes: [far] }, lines);
  assert.deepEqual(notes?.notes, []);
  assert.match(problems[0]!, /^notes\[0\]: /);
  assert.deepEqual(notes?.boxes, valid.boxes);
});

test("checkDebriefNotes keeps a built row with a verdict and scenario, and drops one with no match", () => {
  // The verdict is the agent's call and required, so an old-style row is a problem, not a silent "match".
  const differs = { text: "Slower path.", match: "differs", scenario: "d > t" };
  const old = { text: "No verdict.", file: "server/a.ts" };
  const { notes, problems } = checkDebriefNotes({ ...valid, built: [differs, old] }, lines);
  assert.deepEqual(notes?.built, [differs]);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /^built\[1\]: /);
});

test("a note with a scenario still passes checkDebriefNotes and keeps the scenario", () => {
  // Arrange
  const note = { kind: "watch", file: "server/a.ts", line: 9, text: "Check this.", scenario: "run > works" };
  // Act
  const { notes, problems } = checkDebriefNotes({ ...valid, notes: [note] }, lines);
  // Assert
  assert.deepEqual(problems, []);
  assert.deepEqual(notes?.notes, [note]);
  assert.ok(DEBRIEF_NOTES_FORMAT.includes("scenario"));
});

const parsed = (extra: Partial<DebriefNotes>): DebriefNotes => debriefNotes.parse({ ...valid, ...extra });

test("checkScenarios drops a note naming an unknown scenario and strips an unknown built ref, by original index", () => {
  // Arrange
  const notes = parsed({
    notes: [
      { kind: "note", file: "server/a.ts", line: 1, text: "Known.", scenario: "run > works" },
      { kind: "note", file: "server/a.ts", line: 2, text: "Unknown.", scenario: "x" },
      { kind: "watch", file: "server/a.ts", line: 3, text: "None." },
    ],
    built: [
      { text: "Fine.", match: "match", scenario: "run > works" },
      { text: "Late.", match: "differs", scenario: "gone > test" },
    ],
  });
  // Act
  const result = checkScenarios(notes, ["run > works"]);
  // Assert
  assert.deepEqual(result.notes.notes.map((n) => n.line), [1, 3]);
  assert.deepEqual(result.notes.built, [notes.built[0], { text: "Late.", match: "differs" }]);
  assert.deepEqual(result.stripped, [1]);
  assert.deepEqual(result.problems, [
    'notes[1]: scenario "x" is not a test in this PR',
    'built[1]: scenario "gone > test" is not a test in this PR, so the row names no scenario',
  ]);
});

test("checkScenarios leaves boxes and clean notes untouched", () => {
  const notes = parsed({});
  const result = checkScenarios(notes, []);
  assert.deepEqual(result.notes, notes);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.stripped, []);
});

test("checkScenarios names entries by their place in notes.json when an earlier entry was dropped", () => {
  // Arrange: notes[0] and built[0] are invalid, so the unknown-scenario entries sit at index 1 in the file
  const raw = {
    ...valid,
    notes: [{ kind: "note", file: "server/a.ts" }, { kind: "note", file: "server/a.ts", line: 2, text: "Unknown.", scenario: "x" }],
    built: [{ text: "" }, { text: "Late.", match: "differs", scenario: "gone > test" }],
  };
  // Act
  const checked = checkDebriefNotes(raw, lines);
  const result = checkScenarios(checked.notes as DebriefNotes, [], checked.origin);
  // Assert
  assert.deepEqual(result.problems, [
    'notes[1]: scenario "x" is not a test in this PR',
    'built[1]: scenario "gone > test" is not a test in this PR, so the row names no scenario',
  ]);
  assert.deepEqual(result.stripped, [0]);
});
