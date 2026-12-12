import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoverageAnswer, CoverageFile, CoverageFilters, CoverageLine, Gutter } from "./control-room";
import { codeView, coverageFile, coveragePage, coverageRows, nextUntested, targetLines } from "./coverage-page";

const line = (n: number, gutter: Gutter, changed = false): CoverageLine => ({ n, text: `l${n}`, gutter, changed, fn: gutter ? "parse" : null, tests: [], branches: null });

test("rows give path, % (tested / code lines) and untested changed; non-code files are grouped as not code with null %", () => {
  // Arrange: reader output. 3 of 4 circled lines are tested; the blank line has no circle and does not count.
  const files: CoverageFile[] = [
    { path: "src/parse.ts", code: true, pct: 75, untestedChanged: 1, lines: [line(1, "tested"), line(2, "tested"), line(3, "tested"), line(4, "untested", true), line(5, null)] },
    { path: "README.md", code: false, pct: null, untestedChanged: 0 },
  ];
  // Act
  const rows = coverageRows(files);
  // Assert
  assert.deepEqual(rows.map((r) => [r.path, r.group, r.pct, r.untestedChanged]), [
    ["src/parse.ts", "code", 75, 1],
    ["README.md", "not code", null, 0],
  ]);
});

const by = (layer: "unit" | "e2e", n: number, gutter: Gutter = "tested", changed = false): CoverageLine => ({
  ...line(n, gutter, changed),
  tests: [{ id: `${layer}-t`, layer, last: "passed", flaky: false }],
});
const all: CoverageFilters = { scope: "all", layer: "both", sort: "path" };
const fixture = (): CoverageFile[] => [
  { path: "b.ts", code: true, pct: null, untestedChanged: 0, lines: [by("unit", 1), by("e2e", 2), by("unit", 3, "tested", true), line(4, "untested")] },
  { path: "a.ts", code: true, pct: null, untestedChanged: 2, lines: [line(1, "untested", true), line(2, "untested", true), by("unit", 3)] },
  { path: "c.ts", code: true, pct: null, untestedChanged: 0, lines: [by("unit", 1), by("unit", 2)] },
];

test("scope 'changed' keeps only files with changed lines; 'all' keeps every file", () => {
  // Arrange: c.ts has no changed line
  // Act
  const changed = coverageRows(fixture(), { ...all, scope: "changed" }).map((r) => r.path);
  const every = coverageRows(fixture(), all).map((r) => r.path);
  // Assert
  assert.deepEqual(changed, ["a.ts", "b.ts"]);
  assert.deepEqual(every, ["a.ts", "b.ts", "c.ts"]);
});

test("layer filter recomputes the gutter: Unit counts only unit-covered lines, E2E only e2e-covered, Both any test", () => {
  // Arrange: b.ts lines 1 and 3 are covered by unit, line 2 by e2e, line 4 by nothing
  const pick = (layer: CoverageFilters["layer"]) => {
    const r = coverageRows(fixture(), { ...all, layer }).find((x) => x.path === "b.ts")!;
    return [r.tested, r.codeLines, r.pct, r.untestedChanged];
  };
  // Act + Assert: changed line 3 is untested under E2E, so it counts as untested changed there
  assert.deepEqual(pick("both"), [3, 4, 75, 0]);
  assert.deepEqual(pick("unit"), [2, 4, 50, 0]);
  assert.deepEqual(pick("e2e"), [1, 4, 25, 1]);
});

test("sorts: untested changed most first, % tested lowest first, path alphabetical", () => {
  // Arrange: x has the most untested changed but the highest %; y the lowest %; n.md has no %
  const files: CoverageFile[] = [
    { path: "n.md", code: false, pct: null, untestedChanged: 0 },
    { path: "y.ts", code: true, pct: null, untestedChanged: 0, lines: [line(1, "untested"), line(2, "untested")] },
    { path: "x.ts", code: true, pct: null, untestedChanged: 0, lines: [line(1, "untested", true), ...Array.from({ length: 9 }, (_, i) => line(i + 2, "tested"))] },
  ];
  const order = (sort: CoverageFilters["sort"]) => coverageRows(files, { ...all, sort }).map((r) => r.path);
  // Act + Assert: "% tested" puts files with no % last
  assert.deepEqual(order("untested-changed"), ["x.ts", "n.md", "y.ts"]);
  assert.deepEqual(order("pct"), ["y.ts", "x.ts", "n.md"]);
  assert.deepEqual(order("path"), ["n.md", "x.ts", "y.ts"]);
});

const nav = (): CoverageFile => ({
  path: "src/map.ts",
  code: true,
  pct: null,
  untestedChanged: 0,
  lines: [
    { ...line(10, "untested", true), fn: "parseFeatureMap" },
    line(20, "tested", true),
    line(30, "untested"), // untested but not changed: not a target
    { ...line(48, "untested", true), fn: "parseFeatureMap" },
    line(50, null),
    by("unit", 60, "tested", true),
  ],
});

test("nextUntested walks changed-and-untested lines forward and back, wraps at the ends, and gives null when none", () => {
  // Arrange: targets are lines 10 and 48 only (20 is tested, 30 is not changed, 50 is not code)
  const lines = codeView(nav());
  // Act + Assert: forward skips non-targets
  assert.equal(nextUntested(lines, 10, "next"), 48);
  assert.equal(nextUntested(lines, 20, "next"), 48);
  // wrap forward past the last target, and back past the first
  assert.equal(nextUntested(lines, 48, "next"), 10);
  assert.equal(nextUntested(lines, 10, "prev"), 48);
  assert.equal(nextUntested(lines, 60, "prev"), 48);
  // nothing selected yet: next is the first target, prev the last
  assert.equal(nextUntested(lines, null, "next"), 10);
  assert.equal(nextUntested(lines, null, "prev"), 48);
  // none: every changed line is tested
  assert.equal(nextUntested(codeView({ ...nav(), lines: [line(1, "tested", true), line(2, "untested")] }), 1, "next"), null);
});

test("nextUntested follows the layer filter: a changed line tested only by unit is a target under E2E", () => {
  // Arrange: line 60 is changed and covered by a unit test only
  const lines = codeView(nav(), "e2e");
  // Act + Assert
  assert.equal(nextUntested(lines, 48, "next"), 60);
});

test("each line has an accessible name saying its number, changed, tested state and function", () => {
  // Arrange
  const lines = codeView(nav());
  const name = (n: number) => lines.find((l) => l.n === n)!.label;
  // Act + Assert
  assert.equal(name(48), "Line 48, changed, not tested, in parseFeatureMap");
  assert.equal(name(20), "Line 20, changed, tested, in parse");
  assert.equal(name(30), "Line 30, not tested, in parse");
  assert.equal(name(50), "Line 50, not code");
});

test("popover data gives state, the tests with layer, last status, flaky and the function; the layer filter narrows both", () => {
  // Arrange: line 3 is covered by a flaky failing unit test and a passing e2e test
  const covered: CoverageLine = {
    ...line(3, "tested", true),
    fn: "parseFeatureMap",
    tests: [
      { id: "u1", layer: "unit", last: "failed", flaky: true },
      { id: "e1", layer: "e2e", last: "passed", flaky: false },
    ],
  };
  const file: CoverageFile = { path: "a.ts", code: true, pct: null, untestedChanged: 0, lines: [covered] };
  // Act
  const both = codeView(file)[0].popover;
  const unitOnly = codeView(file, "unit")[0].popover;
  const none = codeView({ ...file, lines: [line(4, "untested")] })[0].popover;
  // Assert
  assert.deepEqual(both, { state: "tested", fn: "parseFeatureMap", tests: covered.tests, branches: null });
  assert.deepEqual(unitOnly.tests, [covered.tests[0]]);
  assert.deepEqual(none, { state: "untested", fn: "parse", tests: [], branches: null });
});

const answer = (over: Partial<CoverageAnswer> = {}): CoverageAnswer => ({
  source: "worktree",
  granularity: "function",
  map: { commit: "8f4b544aa11c0de", builtAt: "2026-12-10T10:00:00Z" },
  reason: null,
  files: [{ path: "src/parse.ts", code: true, pct: 50, untestedChanged: 1, lines: [line(1, "tested"), line(2, "untested", true)] }],
  ...over,
});

test("the header names the map's short commit and level, carries builtAt, and notes that a circle means the function ran", () => {
  // Act
  const page = coveragePage(answer(), undefined, undefined, new Date("2026-12-10T10:20:00Z"));
  // Assert
  assert.equal(page.state, "ready");
  assert.equal(page.header, "Coverage from commit 8f4b544, 20 min ago · function-level");
  assert.equal(page.builtAt, "2026-12-10T10:00:00Z");
  assert.match(page.note ?? "", /● means the function ran/);
  assert.equal(page.rows.length, 1);
});

test("the file route gives each line the next and previous changed-and-untested line, so the page holds no navigation rule", () => {
  // Arrange: targets are lines 10 and 48 (see nextUntested)
  const answer = { source: "worktree", granularity: "function", map: null, reason: null, files: [nav()] } as CoverageAnswer;
  // Act
  const { jumps } = coverageFile(answer);
  // Assert: from a target, from a non-target, and from nothing focused ("start")
  assert.deepEqual(jumps["10"], { next: 48, prev: 48 });
  assert.deepEqual(jumps["20"], { next: 48, prev: 10 });
  assert.deepEqual(jumps.start, { next: 10, prev: 48 });
});

test("loading while there is no answer yet", () => {
  assert.equal(coveragePage(null).state, "loading");
});

test("no map: 'No test map in this checkout yet'; corrupt: the reader's reason", () => {
  // Arrange: the reader says "test map missing" for no map, and another reason for a bad one
  const none = coveragePage(answer({ map: null, reason: "test map missing", files: [] }));
  const bad = coveragePage(answer({ map: null, reason: "test map corrupt (invalid JSON)", files: [] }));
  // Assert
  assert.deepEqual([none.state, none.message], ["no-map", "No test map in this checkout yet"]);
  assert.deepEqual([bad.state, bad.message], ["corrupt", "test map corrupt (invalid JSON)"]);
});

test("stale when a file changed after the map's commit; a map with no commit reads 'freshness unknown', not stale", () => {
  // Arrange
  const stale = coveragePage(answer({ files: [{ ...answer().files[0], stale: true }] }));
  const noCommit = coveragePage(answer({ map: { commit: null, builtAt: null } }));
  // Assert
  assert.equal(stale.state, "stale");
  assert.equal(noCommit.state, "ready");
  assert.match(noCommit.message ?? "", /freshness unknown/i);
  assert.equal(noCommit.header, "Coverage from an unknown commit · function-level");
});

test("a story whose files are all not code says no code changes; an archived snapshot says so and wins", () => {
  // Arrange
  const docs = answer({ files: [{ path: "README.md", code: false, pct: null, untestedChanged: 0 }] });
  // Act
  const none = coveragePage(docs);
  const archived = coveragePage({ ...answer(), source: "snapshot" });
  // Assert
  assert.equal(none.state, "no-code-changes");
  assert.equal(archived.state, "archived");
  assert.match(archived.message ?? "", /archived/i);
  assert.equal(archived.rows.length, 1);
});

test("a run going says 'Running tests…'; a failed one names its exit code and keeps the last line; an archived snapshot disables the button", () => {
  // Act
  const running = coveragePage(answer(), undefined, { state: "running", reason: null, disabled: null });
  const failed = coveragePage(answer(), undefined, { state: "failed", reason: "boom", exitCode: 2, disabled: null });
  const archived = coveragePage({ ...answer(), source: "snapshot" });
  // Assert
  assert.equal(running.header, "Running tests…");
  assert.equal(failed.header, "Rerun failed (exit 2)");
  assert.equal(failed.rerun.reason, "boom");
  assert.equal(archived.rerun.disabled, "worktree archived");
});

const half = (n: number, changed = false): CoverageLine => ({ ...line(n, "half", changed), fn: "f", branches: "1 of 2 branches" });

test("a half line is named 'half tested' with its branches and function, and its popover carries the branches", () => {
  // Arrange
  const file: CoverageFile = { path: "a.ts", code: true, pct: null, untestedChanged: 0, lines: [half(12)] };
  // Act
  const [cell] = codeView(file);
  // Assert
  assert.equal(cell.label, "Line 12, half tested, 1 of 2 branches, in f");
  assert.deepEqual(cell.popover, { state: "half", fn: "f", tests: [], branches: "1 of 2 branches" });
});

test("half lines count as tested in the row's %", () => {
  // Arrange: one tested, one half, one untested line
  const files: CoverageFile[] = [{ path: "a.ts", code: true, pct: null, untestedChanged: 0, lines: [line(1, "tested"), half(2), line(3, "untested")] }];
  // Act
  const [row] = coverageRows(files);
  // Assert
  assert.deepEqual([row.tested, row.codeLines, row.pct], [2, 3, 67]);
});

test("n and N skip changed half lines unless the half toggle is on", () => {
  // Arrange: line 5 is changed and untested, line 8 is changed and half
  const lines = [line(5, "untested", true), half(8, true)];
  const cells = codeView({ path: "a.ts", code: true, pct: null, untestedChanged: 0, lines });
  const answer = { source: "worktree", granularity: "block", map: null, reason: null, files: [{ path: "a.ts", code: true, pct: null, untestedChanged: 0, lines }] } as CoverageAnswer;
  // Act + Assert
  assert.deepEqual(targetLines(cells), [5]);
  assert.deepEqual(targetLines(cells, { half: true }), [5, 8]);
  assert.equal(nextUntested(cells, 5, "next"), 5);
  assert.equal(nextUntested(cells, 5, "next", { half: true }), 8);
  // the file route reads the toggle
  assert.deepEqual(coverageFile(answer).jumps["5"], { next: 5, prev: 5 });
  assert.deepEqual(coverageFile(answer, "both", { half: true }).jumps["5"], { next: 8, prev: 8 });
});

test("a half line under a layer filter is half only when a test of that layer covers it", () => {
  // Arrange: a half line covered by a unit test only
  const file: CoverageFile = { path: "a.ts", code: true, pct: null, untestedChanged: 0, lines: [{ ...half(1), tests: [{ id: "u", layer: "unit", last: "passed", flaky: false }] }] };
  // Act + Assert
  assert.equal(codeView(file, "unit")[0].gutter, "half");
  assert.equal(codeView(file, "e2e")[0].gutter, "untested");
});

test("block maps say block-level, explain half circles and show yellow; function maps never show yellow", () => {
  // Arrange
  const files: CoverageFile[] = [{ path: "src/parse.ts", code: true, pct: null, untestedChanged: 0, lines: [line(1, "tested"), half(2)] }];
  // Act
  const block = coveragePage(answer({ granularity: "block", files }), undefined, undefined, new Date("2026-12-10T10:20:00Z"));
  const fn = coverageFile(answer({ granularity: "function", files }));
  const blockFile = coverageFile(answer({ granularity: "block", files }));
  // Assert
  assert.match(block.header, /· block-level$/);
  assert.equal(block.granularity, "block");
  assert.equal(coveragePage(answer({ granularity: "function", files }), undefined, undefined, new Date("2026-12-10T10:20:00Z")).granularity, "function");
  assert.match(block.note ?? "", /half/i);
  assert.doesNotMatch(block.note ?? "", /means the function ran/);
  assert.deepEqual(blockFile.cells.map((c) => c.gutter), ["tested", "half"]);
  assert.deepEqual(fn.cells.map((c) => c.gutter), ["tested", "tested"]);
});
