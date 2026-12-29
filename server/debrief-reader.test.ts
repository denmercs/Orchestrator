import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReader, findDefinitions, foldGaps, mergeLines, type ReaderLine } from "./debrief-reader";

const nums = (lines: ReaderLine[]) => lines.map((l) => `${l.s}:${l.n ?? "-"}:${l.o ?? "-"}`);
const same = (n: number): ReaderLine => ({ n, o: n, s: "same", text: `l${n}` });
const add = (n: number): ReaderLine => ({ n, o: null, s: "add", text: `l${n}` });

test("mergeLines puts del lines before add lines and numbers both sides", () => {
  const base = "a\nb\nc\nd\n";
  const head = "a\nB\nB2\nc\nd\n";
  const lines = mergeLines(head, base, [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 2, removed: ["b"] }]);
  assert.deepEqual(nums(lines), ["same:1:1", "del:-:2", "add:2:-", "add:3:-", "same:4:3", "same:5:4"]);
  assert.deepEqual(lines.map((l) => l.text), ["a", "b", "B", "B2", "c", "d"]);
});

test("mergeLines handles pure insertions and pure deletions from -U0 hunks", () => {
  const inserted = mergeLines("a\nx\nb\n", "a\nb\n", [{ oldStart: 1, oldLines: 0, newStart: 2, newLines: 1, removed: [] }]);
  assert.deepEqual(nums(inserted), ["same:1:1", "add:2:-", "same:3:2"]);
  const deleted = mergeLines("a\nc\n", "a\nb\nc\n", [{ oldStart: 2, oldLines: 1, newStart: 1, newLines: 0, removed: ["b"] }]);
  assert.deepEqual(nums(deleted), ["same:1:1", "del:-:2", "same:2:3"]);
});

test("mergeLines treats an added file as all add and a deleted file as all del", () => {
  assert.deepEqual(nums(mergeLines("a\nb\n", undefined, [])), ["add:1:-", "add:2:-"]);
  assert.deepEqual(nums(mergeLines(undefined, "a\nb\n", [])), ["del:-:1", "del:-:2"]);
  assert.deepEqual(mergeLines(undefined, undefined, [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, removed: ["a"] }]).map((l) => l.text), ["a"]);
  assert.deepEqual(mergeLines("", undefined, []), []);
});

test("foldGaps hides all but changed lines plus three of context, and kept lines", () => {
  const lines = [...Array.from({ length: 20 }, (_, i) => same(i + 1)), add(21), ...Array.from({ length: 10 }, (_, i) => same(i + 22))];
  assert.deepEqual(foldGaps(lines, []), [{ from: 0, to: 16 }, { from: 24, to: 30 }]);
  assert.deepEqual(foldGaps(lines, new Set([5])), [{ from: 0, to: 3 }, { from: 5, to: 16 }, { from: 24, to: 30 }]);
});

test("foldGaps returns none when nothing is hidden, and one gap over an unchanged file", () => {
  assert.deepEqual(foldGaps([same(1), add(2), same(3)], []), []);
  assert.deepEqual(foldGaps([], []), []);
  assert.deepEqual(foldGaps(Array.from({ length: 5 }, (_, i) => same(i + 1)), []), [{ from: 0, to: 4 }]);
});

test("findDefinitions maps declared names to their first file and head line", () => {
  const defs = findDefinitions([
    { path: "src/b.ts", text: "export function dup() {}\nconst other = 1;\n" },
    { path: "src/a.ts", text: "// head\nexport default async function dup() {}\nexport class Box {}\nlet n = 0;\ntype T = string;\ninterface Shape {}\nexport enum Color { Red }\nclass X {\n  var inner = 1;\n  const nested = 2;\n}\n" },
    { path: "README.md", text: "function docOnly() {}\n" },
  ]);
  assert.deepEqual(defs.dup, { file: "src/a.ts", line: 2 });
  assert.deepEqual(defs.Box, { file: "src/a.ts", line: 3 });
  assert.deepEqual(defs.n, { file: "src/a.ts", line: 4 });
  assert.deepEqual(defs.T, { file: "src/a.ts", line: 5 });
  assert.deepEqual(defs.Shape, { file: "src/a.ts", line: 6 });
  assert.deepEqual(defs.Color, { file: "src/a.ts", line: 7 });
  assert.deepEqual(defs.nested, { file: "src/a.ts", line: 10 });
  assert.deepEqual(defs.other, { file: "src/b.ts", line: 2 });
  assert.equal(defs.docOnly, undefined);
});

test("buildReader sorts files by path and builds lines, gaps, defs, stops and notes", () => {
  const body = (changed: string) => `${Array.from({ length: 20 }, (_, i) => (i === 9 ? changed : `const a${i + 1} = ${i + 1};`)).join("\n")}\n`;
  const reader = buildReader({
    files: [
      { path: "src/old.ts", status: "D", baseText: "export const gone = 1;\n", hunks: [] },
      { path: "logo.png", status: "A", binary: true, hunks: [] },
      { path: "src/new.ts", status: "A", headText: "export const fresh = a1;\n", hunks: [] },
      { path: "docs/a.md", status: "M", headText: "# <b>\nx\n", baseText: "# <b>\nx\n", hunks: [] },
      {
        path: "src/mod.ts",
        status: "M",
        headText: body("const changed = 1;"),
        baseText: body("const before = 1;"),
        hunks: [{ oldStart: 10, oldLines: 1, newStart: 10, newLines: 1, removed: ["const before = 1;"] }],
      },
    ],
    stops: [{ file: "src/mod.ts", line: 20, why: "the end" }],
    notes: [{ kind: "decision", file: "src/mod.ts", line: 3, text: "why", rejected: "other", scenario: "s1" }],
  });
  assert.deepEqual(reader.files.map((f) => `${f.path}:${f.status}:${f.lang}`), [
    "docs/a.md:M:plain",
    "logo.png:A:plain",
    "src/mod.ts:M:ts",
    "src/new.ts:A:ts",
    "src/old.ts:D:ts",
  ]);
  const [md, png, mod, fresh, gone] = reader.files;
  assert.equal(png!.binary, true);
  assert.deepEqual([png!.lines, png!.gaps], [[], []]);
  assert.equal(md!.binary, undefined);
  assert.equal(md!.lines[0]!.h, "# &lt;b&gt;");
  assert.deepEqual(md!.gaps, [{ from: 0, to: 1 }]);
  assert.deepEqual(mod!.lines.slice(8, 12).map((l) => `${l.s}:${l.n ?? "-"}:${l.o ?? "-"}`), ["same:9:9", "del:-:10", "add:10:-", "same:11:11"]);
  assert.match(mod!.lines[9]!.h, /before/);
  assert.match(mod!.lines[0]!.h, /<span class="[^"]+">const<\/span>/);
  // changed lines +-3 are shown; the note on line 3 and the stop on line 20 are kept out of the gaps
  assert.deepEqual(mod!.gaps, [{ from: 0, to: 1 }, { from: 3, to: 5 }, { from: 14, to: 19 }]);
  assert.deepEqual(fresh!.lines.map((l) => l.s), ["add"]);
  assert.deepEqual(gone!.lines.map((l) => `${l.s}:${l.o}`), ["del:1"]);
  assert.deepEqual(reader.defs.fresh, { file: "src/new.ts", line: 1 });
  assert.deepEqual(reader.defs.changed, { file: "src/mod.ts", line: 10 });
  assert.equal(reader.defs.gone, undefined);
  assert.deepEqual(reader.stops, [{ file: "src/mod.ts", line: 20, why: "the end" }]);
  assert.deepEqual(reader.notes, [{ kind: "decision", file: "src/mod.ts", line: 3, text: "why", rejected: "other" }]);
});

test("a removed line that opens a block comment does not colour the head lines after it", () => {
  const base = "/* open\nconst a = 1;\n";
  const head = "const a = 1;\nconst b = 2;\n";
  const reader = buildReader({
    files: [{ path: "x.ts", status: "M", headText: head, baseText: base, hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, removed: ["/* open"] }], binary: false }],
    stops: [],
    notes: [],
  });
  const lines = reader.files[0]!.lines;
  assert.equal(lines[0]!.s, "del");
  assert.match(lines[0]!.h, /class="c"/);
  for (const line of lines.slice(1)) assert.doesNotMatch(line.h, /class="c"/);
  assert.match(lines[1]!.h, /class="k">const/);
});

test("buildReader passes scenarios through sorted by name without changing the input, and defaults to none", () => {
  const input = [
    { name: "b", file: "t.test.ts", passed: false, lines: { "x.ts": [2] } },
    { name: "a", file: "t.test.ts", passed: true, lines: { "x.ts": [1] } },
  ];
  const reader = buildReader({ files: [], stops: [], notes: [], scenarios: input });
  assert.deepEqual(reader.scenarios.map((s) => s.name), ["a", "b"]);
  assert.deepEqual(input.map((s) => s.name), ["b", "a"], "the input order is left alone");
  assert.deepEqual(buildReader({ files: [], stops: [], notes: [] }).scenarios, []);
});
